'use strict';

/**
 * Bluetooth transport for the Jura Smart Connect ("TT214H BlueFrog"), the
 * counterpart of JuraClient for the contract in lib/transport.js. One session
 * per poll (plan A2): find, connect, a preflight on the characteristics, GATT
 * operations one at a time, close.
 *
 * Facts from AlexxIT/Jura (MIT, https://github.com/AlexxIT/Jura): the
 * characteristic UUIDs (custom_components/jura/core/client.py, lines 22 to
 * 29), and the service UUID (issue #52). The preflight finds the service and
 * the characteristics by their 16-bit id, on the Jura base, the Bluetooth base
 * or as a bare short form, and every read and write uses the UUIDs as the
 * peripheral reported them. Issue #74 is the lesson behind _fail: a failed
 * read left the connection open and the leak killed the host.
 *
 *  - ONE queue for every GATT operation, each with its own timeout: a list of
 *    waiting jobs and a pump that runs at most one of them at a time. The
 *    heartbeat goes in front of the jobs that WAIT, never in front of the one
 *    that runs, and at most one heartbeat waits at a time.
 *  - Every error goes through classifyBleError and the connection is closed
 *    before it is thrown, so no half-open connection stays behind.
 *  - A close() cancels every connect() that was called before it, also one
 *    that still waits in the queue (the generation counter _gen).
 *  - A GATT job belongs to the session it was planned in (the session counter
 *    _session, see there). One that runs after that session ended is refused
 *    with BLE_DISCONNECTED: it does not count as a GATT error and it does not
 *    close the session that is live now. A heartbeat write that fails after its
 *    session ended is refused the same way, without a failure line.
 *  - A heartbeat keeps the dongle from dropping the link (about 20 s without
 *    one, plan: at most 9 s between two; one write that fails on a weak signal
 *    is a miss and the session goes on, see HEARTBEAT_MISS_LIMIT_MS): [key,
 *    0x7F, 0x80] on P Mode, as AlexxIT client.py lines 94 to 110 and encrypt()
 *    lines 219 to 222. The first one is part of connect(): written right after
 *    the preflight, and a failing one is a failure of connect(). The timer for
 *    the next ones starts after the last liveness check of a connect and stops,
 *    synchronously, in close() and in _closeSession().
 *  - A statistics read (readTotalBrewCount, readMaintenancePercent) is a
 *    SEQUENCE of GATT steps, each its own queue item: write the command, wait,
 *    poll the command characteristic until it is ready, read the data. The
 *    waits are outside the queue, so heartbeats and status reads go through
 *    them. The sequence holds the session it was asked for in, and two
 *    sequences never overlap (they share one command characteristic). See
 *    _readStats. Source: AlexxIT client.py read_statistics_data, device.py;
 *    the delay before the first poll and the "invalid command" byte are facts
 *    from the README of Jutta-Proto protocol-bt-cpp (facts only, no code: GPL).
 *  - The key from the advertisement lives only in the private field #key: not
 *    in a return value, an error, a log line, JSON or util.inspect. Log lines
 *    come from bleEvent, which has an allowlist of fields.
 *  - #lastKey keeps the key of the last successful connect in RAM, for one
 *    comparison only: the boolean `keySame` on the `connected` line. It is never
 *    used to connect, for the heartbeat, a read or a brew, and like #key it is in
 *    no return value, error, log line, JSON or util.inspect. close() ends a
 *    session, not the client, so it stays until the client is dropped with its device.
 */

const { BleError, classifyBleError } = require('./bleErrors');
const { bleEvent } = require('./bleLog');
const { normalizeUuid, uuid16, parseManufacturerData } = require('./bleAdvertisement');
const { encdec, encodeWithKey, decodeKeyed } = require('./bleCipher');
const { decodeAlertBits } = require('./statusBits');

// Written with dashes here, in the Jura vendor form, and only used to know WHICH
// 16-bit ids are meant. The UUIDs that go to Homey are the ones the peripheral
// reported in the preflight (#gatt), passed through normalizeUuid: 32 hex
// characters, lower case, no dashes, the form that is proven there. A dongle may
// report the Bluetooth base form (0000xxxx-0000-1000-8000-00805f9b34fb) instead,
// or a bare short form (4 or 8 hex characters), which then goes back as such.
const SERVICE_UUID = '5a401523-ab2e-2548-c435-08c300000710';
const CHAR = {
  status: '5a401524-ab2e-2548-c435-08c300000710',
  pMode: '5a401529-ab2e-2548-c435-08c300000710',
  statsCommand: '5a401533-ab2e-2548-c435-08c300000710',
  statsData: '5a401534-ab2e-2548-c435-08c300000710',
};
// What the prototype needs from each characteristic: reading, or writing.
const NEEDED = [[CHAR.status, false], [CHAR.pMode, true], [CHAR.statsCommand, true], [CHAR.statsData, false]];

// O7: placeholders until they are measured (plan O7). `heartbeat` is the
// timeout of the write of one heartbeat. `stats` is the deadline of a whole
// statistics sequence, `statsFirstPoll` the wait between the write of the command
// and the first poll, and `statsPoll` the wait between two later polls: O4 and O7,
// placeholders as well. 800 ms is AlexxIT's interval (client.py, read_statistics_data);
// he polls up to 30 times, which is 24 s. The deadline was 10 s, our own guess. A tester's
// log (2026-12-06) measured it: mode 1 was ready at poll 8 or 9, the good rounds ended at
// 11.1 to 11.6 s, and the 10 s deadline cut 8 of the 12 mode-1 rounds; mode 8 ended at
// 6.7 to 9.1 s. How long mode 1 can take beyond 11.6 s is not known; 20 s leaves room and
// stays under AlexxIT's 24 s. The waits are outside the GATT queue, so the heartbeat runs on
// during the longer round. 1200 ms comes from the README of Jutta-Proto protocol-bt-cpp
// ("read from it after a delay of 1200 ms"; the fact only, that code is GPL): until then the
// dongle may still show the state of the PREVIOUS result, which reads as "ready". `mfrRetry`
// is the pause before the one extra find() of a connect whose advertisement had no usable
// manufacturer data (BLE_NO_MFR_DATA, see _connectOnce): a placeholder as well. The
// advertising interval of the dongle is not known, and an answer that comes back within a
// fraction of a second may be a remembered one, so the second find() is not asked at once.
const DEFAULT_TIMEOUTS = {
  connect: 15000, gatt: 3000, close: 3000, heartbeat: 1000, stats: 20000, statsPoll: 800, statsFirstPoll: 1200, mfrRetry: 1500,
};
// O7: a placeholder as well.
//
// The time budget. AlexxIT: a heartbeat 10 s after the last one is too late, 9 s
// is fine. The ticks come every heartbeatMs. The worst gap between two
// heartbeats ARRIVING at the dongle is:
//   heartbeatMs        the period of the ticks
//   + gatt             a tick fires just after a job started: the heartbeat
//                      waits for it, at most its timeout (a longer one is
//                      refused when it is planned)
//   + heartbeat        the write of the second heartbeat takes at most its
//                      timeout, while the first one arrived at once
//   = 5000 + 3000 + 1000 = 9000 ms.
// Between two STARTS of a write the worst gap is heartbeatMs + gatt; that is
// what hbMaxGapMs measures: the running heartbeat, the starts of two writes of one
// session. The first tick counts from the START of the first write (see _startHeartbeat).
// The constructor refuses a sum above the budget, and a heartbeatMs below gatt:
// the heartbeat goes in front of the waiting jobs, so a period shorter than one
// write keeps the other jobs waiting for ever.
// Not covered: the gap from the moment the link is up to the first heartbeat is
// the preflight, and the preflight only has the connect timeout. That gap is not in
// hbMaxGapMs. The time until the dongle has its first heartbeat is discoveryMs plus
// hbWriteMs, both on the connected line.
const DEFAULT_HEARTBEAT_MS = 5000;
// The age of an advertisement in whole ms: now minus adv.timestamp (a number or a Date;
// SDK v3 BleAdvertisement: "Timestamp of the last time it was discovered"), or null when
// that is missing, not a finite number, or outside 0 to an hour. The unit and type on a
// real Homey are not determined, the range keeps a wrong unit out. Never throws, and the
// raw timestamp is never logged.
const MAX_ADVERTISEMENT_AGE_MS = 3600000;
function advertisementAge(adv, now) {
  try {
    const stamp = adv ? adv.timestamp : undefined;
    const at = stamp instanceof Date ? stamp.getTime() : stamp;
    if (typeof at !== 'number' || !Number.isFinite(at)) return null;
    const age = now - at;
    return age >= 0 && age <= MAX_ADVERTISEMENT_AGE_MS ? Math.round(age) : null;
  } catch {
    return null;
  }
}
// The shape of an advertisement, for the log: whether it has a local name (a boolean), how many
// service uuids it lists (a number) and whether it is connectable (a boolean), never the name, a
// uuid, a byte, the address or the id. SDK v3 BleAdvertisement: connectable "Indicates if Homey
// can connect to the peripheral", localName "The local name of the peripheral", serviceUuids
// "Array of service uuids". Each property is read once, in a guard of its own: hasName is false
// when the name is missing or not a string; uuidCount and connectable are left out when missing or
// of another type; any field is left out when the read throws. Never throws.
function advertisementShape(adv) {
  const out = {};
  try {
    const name = adv.localName;
    out.hasName = typeof name === 'string' && name.length > 0;
  } catch {
    // left out
  }
  try {
    const list = adv.serviceUuids;
    if (Array.isArray(list)) out.uuidCount = list.length;
  } catch {
    // left out
  }
  try {
    const connectable = adv.connectable;
    if (typeof connectable === 'boolean') out.connectable = connectable;
  } catch {
    // left out
  }
  return out;
}
const HEARTBEAT_BUDGET_MS = 9000;
// O7: placeholders as well. After a heartbeat write that failed (a timeout, or a GATT
// error with the link still up) the session goes on, as long as the failure ends less
// than HEARTBEAT_MISS_LIMIT_MS after the START of the last heartbeat that succeeded.
// The dongle drops the link after about 20 s without a heartbeat (Jutta-Proto README:
// "stays initially connected for 20 seconds"; issue #6 of this project). The next attempt
// ends at most 9000 ms after the one before it (the budget above), so a failure that is
// tolerated under 10000 ms is followed by an attempt that ends before 19000 ms: the
// session ends on our side before the dongle drops it. Measured from the START of the
// good write, not its end: the write itself may take its whole timeout.
const DONGLE_DROP_MS = 20000;
const HEARTBEAT_MISS_LIMIT_MS = DONGLE_DROP_MS - HEARTBEAT_BUDGET_MS - 1000;
// The first miss of a streak gets one quick retry after this long, not after the next
// tick: without it one miss puts the next heartbeat at 10 s or later, the value AlexxIT
// calls too late. Not 0: after a timeout the write may still run in Homey.
const HEARTBEAT_RETRY_MS = 1000;
// The codes of a heartbeat failure that count as a miss. Every other code (the link is
// gone, not paired, not permitted) ends the session at once. BLE_UNKNOWN does not prove
// the link is up (athombv/homey#490: "ATT error 0x0e" on a lost link), which is why the
// tolerance is bounded by time.
const HEARTBEAT_TOLERATED = new Set(['BLE_TIMEOUT', 'BLE_UNKNOWN']);
// What a heartbeat writes: byte 0 is a placeholder, encodeWithKey puts the key there.
const HEARTBEAT_FRAME = [0x00, 0x7f, 0x80];
// The statistics command (AlexxIT client.py read_statistics_data): byte 0 is a
// placeholder for the key, then 0x00, the mode, and two 0xFF bytes. Mode 1 is the
// total; mode 8 is the maintenance bank, an assumption (plan O6).
const STATS_MODE_TOTAL = 1;
const STATS_MODE_MAINTENANCE = 8;
const statsCommand = (mode) => [0x00, 0x00, mode, 0xff, 0xff];
// Byte 1 of the command characteristic is 225 while the machine is not ready
// (client.py). Plan O4: the signal is an assumption until it is measured.
const STATS_BUSY = 225;
// Byte 0 of the raw command characteristic is 0x0E for a command the machine does not
// accept; any other value is success (Jutta-Proto README: "does not start with 0x0E").
const STATS_INVALID = 0x0e;
// Both modes need 3 bytes: the total is one chunk of 3, maintenance is three percentages.
const STATS_MIN_BYTES = 3;
// A maintenance percentage is 0 to 100, or 255 when the machine does not track that type.
const MAINTENANCE_MAX_PERCENT = 100;
const MAINTENANCE_NOT_TRACKED = 0xff;

const newStats = () => ({
  connects: 0, gattOps: 0, gattErrors: 0, timeouts: 0, closeFailures: 0, lateConnects: 0,
  // Heartbeats that were written, and the longest gap in ms between the starts of
  // two writes within one session: the running heartbeat only (the first write is not counted).
  // Heartbeats are not GATT operations: gattOps stays apart. hbMissed counts the
  // heartbeat writes that failed and were tolerated (see HEARTBEAT_MISS_LIMIT_MS).
  heartbeats: 0, hbMissed: 0, hbMaxGapMs: 0,
  // Polls for "ready" that answered (each is a GATT operation too, and is in gattOps
  // as well), and statistics sequences that began, also those refused at once.
  statsPolls: 0, statsRuns: 0,
});
// Homey may spell a property 'writeWithoutResponse' or in another case or style.
const propName = (p) => String(p).toLowerCase().replace(/[^a-z]/g, '');

// The probe (plan S14): what a tester needs to read the measurement plan off one log
// line. Booleans, numbers and fixed words only, never bytes and never the key. Per
// characteristic the properties as words from this list (propName is the key: the
// spelling is lower case, without separators), or 'missing' or 'unknown'.
const PROBE_PROPERTY_WORDS = {
  read: 'read', write: 'write', writewithoutresponse: 'writeWithoutResponse', notify: 'notify', indicate: 'indicate',
};
const PROBE_PROPERTY_ORDER = ['read', 'write', 'writeWithoutResponse', 'notify', 'indicate', 'other'];
const newProbe = () => ({
  properties: {
    status: 'unknown', pMode: 'unknown', statsCommand: 'unknown', statsData: 'unknown',
  },
  // True once the preflight has filled in the properties (also when it then throws).
  preflight: false,
  rssi: null,
  connectMs: null,
  // One record per statistics sequence of the session, see _probeSequence.
  stats: [],
});

// Four booleans about one poll of the statistics command characteristic (plan O4: is
// the "busy" signal a byte of the raw reply or of the decoded one). The bytes and the
// key stay in here: only booleans leave.
function pollFlags(raw, key) {
  const flags = {
    rawB0is0E: false, rawB1isE1: false, decB0is0E: false, decB1is00: false,
  };
  if (!(raw instanceof Uint8Array)) return flags;
  flags.rawB0is0E = raw.length >= 1 && raw[0] === STATS_INVALID;
  flags.rawB1isE1 = raw.length >= 2 && raw[1] === STATS_BUSY;
  try {
    const decoded = encdec(raw, key);
    flags.decB0is0E = decoded.length >= 1 && decoded[0] === STATS_INVALID;
    flags.decB1is00 = decoded.length >= 2 && decoded[1] === 0x00;
  } catch {
    // no usable key: the decoded booleans stay false
  }
  return flags;
}

// The comparisons are written so that a missing or NaN value fails them too.
function assertHeartbeatBudget(heartbeatMs, gattMs, writeMs) {
  if (!(heartbeatMs > 0 && heartbeatMs <= HEARTBEAT_BUDGET_MS)) {
    throw new RangeError(`heartbeatMs must be above 0 and at most ${HEARTBEAT_BUDGET_MS} ms, got ${heartbeatMs}`);
  }
  if (!(heartbeatMs + gattMs + writeMs <= HEARTBEAT_BUDGET_MS)) {
    throw new RangeError(`heartbeatMs (${heartbeatMs}) plus the gatt timeout (${gattMs}) plus the heartbeat timeout (${writeMs}) must be at most ${HEARTBEAT_BUDGET_MS} ms`);
  }
  if (!(heartbeatMs >= gattMs)) {
    throw new RangeError(`heartbeatMs (${heartbeatMs}) must be at least the gatt timeout (${gattMs}), or the heartbeats starve the other jobs`);
  }
}

// The comparisons are written so that a missing or NaN value fails them too.
function assertStatsTimeouts(firstPollMs, pollMs, statsMs) {
  if (!(Number.isFinite(firstPollMs) && firstPollMs > 0)) {
    throw new RangeError(`timeouts.statsFirstPoll must be a positive number of ms, got ${firstPollMs}`);
  }
  if (!(Number.isFinite(pollMs) && pollMs > 0)) {
    throw new RangeError(`timeouts.statsPoll must be a positive number of ms, got ${pollMs}`);
  }
  if (!(Number.isFinite(statsMs) && statsMs > 0)) {
    throw new RangeError(`timeouts.stats must be a positive number of ms, got ${statsMs}`);
  }
  if (!(firstPollMs <= statsMs)) {
    throw new RangeError(`timeouts.statsFirstPoll (${firstPollMs}) must be at most timeouts.stats (${statsMs})`);
  }
  if (!(pollMs <= statsMs)) {
    throw new RangeError(`timeouts.statsPoll (${pollMs}) must be at most timeouts.stats (${statsMs})`);
  }
}

class BleClient {
  #ble;
  #uuid;
  #peripheral = null;
  #key = null;
  // Key of the last successful connect, only to log keySame. Never used for anything else.
  #lastKey = null;
  // The UUIDs of the live session as the peripheral reported them, found by the preflight:
  // { service, status, pMode, statsCommand, statsData, base }, or null. Private, like the key.
  #gatt = null;
  // The heartbeat of the live session, or null: { session, timer, lastStartAt, waiting, retry, missed, first }.
  // Private, like the key: a timer handle does not belong in inspect or JSON.
  #hb = null;
  // The pending waits of statistics sequences: { timer, resolve }. Private, like #hb:
  // a timer handle does not belong in inspect or JSON.
  #waits = new Set();

  /**
   * @param {object} opts
   * @param {object} opts.ble  homey.ble (a FakeManagerBLE in tests)
   * @param {string} opts.peripheralUuid  the uuid of the dongle's peripheral
   * @param {object} [opts.profile]  result of profileLib.getProfile()
   * @param {(line: string) => void} [opts.logger]  receives one redacted line
   * @param {{connect?: number, gatt?: number, close?: number, heartbeat?: number, stats?: number, statsPoll?: number, statsFirstPoll?: number, mfrRetry?: number}} [opts.timeouts]  in ms; mfrRetry is the pause before the one extra find() of a connect whose advertisement has no usable manufacturer data; heartbeat is the timeout of one heartbeat write; stats is the deadline of a whole statistics sequence, statsFirstPoll the wait between the write of the command and the first poll and statsPoll the wait between two later polls; all three positive, and statsFirstPoll and statsPoll at most stats, or the constructor throws
   * @param {number} [opts.heartbeatMs]  interval of the heartbeat in ms; with the gatt and heartbeat timeouts at most 9000, and at least the gatt timeout, or the constructor throws
   * @param {Function} [opts.setTimeout]  default: the global; a device can pass homey.setTimeout
   * @param {Function} [opts.clearTimeout]  default: the global
   */
  constructor(opts = {}) {
    this.#ble = opts.ble;
    this.#uuid = opts.peripheralUuid;
    this.profile = opts.profile || null;
    this._logger = typeof opts.logger === 'function' ? opts.logger : null;
    this._timeouts = Object.assign({}, DEFAULT_TIMEOUTS, opts.timeouts);
    this._heartbeatMs = opts.heartbeatMs === undefined ? DEFAULT_HEARTBEAT_MS : opts.heartbeatMs;
    assertHeartbeatBudget(this._heartbeatMs, this._timeouts.gatt, this._timeouts.heartbeat);
    assertStatsTimeouts(this._timeouts.statsFirstPoll, this._timeouts.statsPoll, this._timeouts.stats);
    const { setTimeout: setT = setTimeout, clearTimeout: clearT = clearTimeout } = opts;
    this._setTimer = (fn, ms) => setT(fn, ms);
    this._clearTimer = (handle) => clearT(handle);
    // The waiting jobs, in the order they will run, and whether one runs now.
    this._jobs = [];
    this._busy = false;
    this._attempt = null;
    // Statistics sequences run one after the other, on a chain of their own next
    // to the GATT queue: they share one command characteristic, but the queue
    // stays free for the heartbeat. The waits of a sequence that are pending are in
    // #waits, so the end of a session can wake them (see _wakeWaits).
    this._statsChain = Promise.resolve();
    // Two counters, for two different questions:
    //  - _gen: was close() called after this connect() was asked for? Only the
    //    public close() raises it. It cancels connect() calls.
    //  - _session: is this still the connection a job was planned for? It rises
    //    each time a session ENDS, wherever that happens (close(), a failure,
    //    the disconnect event, a connect() that replaces the session), so the
    //    next session never has an id that a job of an earlier one carries.
    //    A job planned while no session is live carries the id of the session
    //    that ended last. It only runs on the next session when no session ends
    //    in between. A connect() that fails after it has a peripheral (in the
    //    preflight or at the first heartbeat) ends one, so such a job is then
    //    refused, although a later connect() may succeed. The contract: first
    //    await connect(), and plan reads after that.
    this._gen = 0;
    this._session = 0;
    this._stats = newStats();
    // The probe of the last session, see takeProbe. Replaced at every connect().
    this._probe = newProbe();
    // The FIRST cause that ended the session (a BleError), null until it ends.
    this.lastCloseReason = null;
    this._onDisconnect = () => {
      if (!this.lastCloseReason) this.lastCloseReason = new BleError('BLE_DISCONNECTED', 'disconnect', 'The peripheral disconnected');
      this._closeSession().catch(() => {});
    };
  }

  get connected() {
    return this.#peripheral !== null;
  }

  /**
   * Find the dongle, read its key and model from the advertisement, connect
   * and run the preflight, then write the first heartbeat. `timeoutMs` covers
   * all of it. An advertisement without usable manufacturer data
   * (BLE_NO_MFR_DATA) gets one more find() after timeouts.mfrRetry, only when that
   * pause ends in the first half of `timeoutMs`; when the second has none either,
   * connect() fails with BLE_NO_MFR_DATA as before. A find() that rejects is not
   * tried again. Each try writes one `advertisement` line with the length of the
   * manufacturer data, never its content, and the age of the advertisement at the
   * moment find() returned (ageMs, also on the `connected` line). A heartbeat that cannot be
   * written is a failure of connect(), with the code of the cause (BLE_WRITE_NOT_PERMITTED,
   * BLE_NOT_PAIRED, BLE_TIMEOUT, ...). On success the heartbeat runs until the session ends.
   * The `connected` line carries findMs, discoveryMs and hbWriteMs (durations). A
   * `failed` line of a connect carries a detail for BLE_TIMEOUT and BLE_DISCONNECTED as well
   * (redacted like every detail), but only when the failure's step is 'connect': a heartbeat or
   * find failure keeps its own step and has no detail. Its rssi and findMs belong to the last
   * find() that returned while the attempt was still live, and are left out while a second find()
   * is pending.
   *
   * Contract: `await connect()` first, and plan reads (_gatt, _readRaw) only
   * after it has resolved. A read planned before that is bound to the session
   * that is live (or last ended) at that moment, and is refused when that
   * session is not the one the connect ends up with.
   * @param {number} [timeoutMs]
   * @returns {Promise<{state: 'CONNECTED', model: {label: string, profileCode: string}|null, article: number}>}
   */
  async connect(timeoutMs = this._timeouts.connect) {
    const gen = this._gen; // taken now: a close() while this waits in the queue cancels it
    return this._enqueue(async () => {
      await this._closeSession(); // never two sessions at once
      this.lastCloseReason = null;
      this._probe = newProbe(); // the probe is of one session
      // retryBy: the latest moment at which the pause before the second find() may end
      // rssi and findMs: of the last advertisement this attempt read, for the log of a failure
      const attempt = {
        abandoned: false, gen, retryBy: Date.now() + timeoutMs / 2, rssi: null, findMs: null,
      };
      this._attempt = attempt;
      try {
        return await this._withTimeout(() => this._connectOnce(attempt), timeoutMs, 'connect');
      } catch (err) {
        throw await this._fail(err, 'connect', attempt);
      } finally {
        this._attempt = null;
      }
    });
  }

  async _connectOnce(attempt) {
    this._assertLive(attempt);
    const started = Date.now();
    const probe = this._probe; // of this attempt: a later connect() has a probe of its own
    let adv = await this._find();
    let findMs = Date.now() - started;
    let ageMs = advertisementAge(adv, Date.now());
    this._assertLive(attempt);
    probe.rssi = Number.isFinite(adv.rssi) ? adv.rssi : null; // here, so that a failure further on still has it
    attempt.rssi = probe.rssi;
    attempt.findMs = findMs;
    let parsed;
    try {
      parsed = parseManufacturerData(adv.manufacturerData);
    } catch (err) {
      if (!err || err.code !== 'BLE_NO_MFR_DATA') throw err;
      // One more try, never a loop. Skipped, not shortened, when the pause would end
      // after half the deadline: the poll then fails as it always did.
      const pause = this._timeouts.mfrRetry;
      const retry = pause >= 0 && Date.now() + pause <= attempt.retryBy;
      this._logAdvertisement(adv, probe, 1, started, err.code, retry ? 'retry' : 'noretry', ageMs, findMs);
      if (!retry) throw err;
      await this._statsWait(pause); // the end of the attempt (close(), the connect timeout) wakes it
      this._assertLive(attempt);
      const againAt = Date.now();
      attempt.findMs = null; // the first find is not the one that is pending now
      attempt.rssi = null; // nor is the rssi of its advertisement
      adv = await this._find();
      findMs = Date.now() - againAt;
      ageMs = advertisementAge(adv, Date.now());
      this._assertLive(attempt);
      probe.rssi = Number.isFinite(adv.rssi) ? adv.rssi : null;
      attempt.rssi = probe.rssi;
      attempt.findMs = findMs;
      try {
        parsed = parseManufacturerData(adv.manufacturerData);
      } catch (again) {
        this._logAdvertisement(adv, probe, 2, started, again && again.code, 'nothelped', ageMs, findMs);
        throw again;
      }
      this._logAdvertisement(adv, probe, 2, started, null, 'helped', ageMs, findMs);
    }
    const { key, articleNumber, model } = parsed;
    this._assertLive(attempt);
    const peripheral = await adv.connect();
    if (!this._isLive(attempt)) {
      // Timed out or closed while the stack was still connecting: do not leave it open.
      this._stats.lateConnects += 1;
      await this._disconnect(peripheral);
      this._assertLive(attempt);
    }
    this.#peripheral = peripheral;
    this.#key = key;
    peripheral.on('disconnect', this._onDisconnect);
    this._stats.connects += 1;
    const linkUpAt = Date.now();
    const hb = this._newHeartbeat(linkUpAt); // discoveryMs counts from the moment the link is up
    const gatt = await this._preflight(peripheral, probe);
    const discoveryMs = Date.now() - linkUpAt;
    this._assertLive(attempt);
    this.#gatt = gatt;
    // The first heartbeat is part of the connect: the dongle gets one before this
    // returns, and a dongle that cannot take it is a failed connect.
    try {
      await this._writeHeartbeat(hb, peripheral, key, gatt);
    } catch (err) {
      throw classifyBleError(err, 'heartbeat');
    }
    const hbWriteMs = Date.now() - hb.lastStartAt; // lastStartAt is the start of that first write now
    this._assertLive(attempt);
    this._startHeartbeat(hb); // only now: nothing below can end this attempt any more
    // keySame: a comparison only, left out on the first connect of this client.
    const keySame = this.#lastKey === null ? null : this.#lastKey === key;
    this.#lastKey = key;
    probe.connectMs = Date.now() - started;
    const fields = { step: 'connect', article: articleNumber, model: model && model.profileCode, rssi: adv.rssi, ms: Date.now() - started, findMs, discoveryMs, hbWriteMs, state: gatt.base === 'jura' ? 'juraBase' : (gatt.base === 'bluetooth' ? 'btBase' : 'shortUuid') };
    if (ageMs !== null) fields.ageMs = ageMs;
    if (keySame !== null) fields.keySame = keySame;
    this._log('connected', fields);
    return { state: 'CONNECTED', model, article: articleNumber };
  }

  // find() with its errors classified; a rejection is never tried again.
  async _find() {
    try {
      return await this.#ble.find(this.#uuid);
    } catch (err) {
      throw classifyBleError(err, 'find');
    }
  }

  // One line per try of an advertisement without usable manufacturer data: the
  // LENGTH of the data (0 when missing), never a byte of it (byte 0 is the key). `ageMs` is
  // the age of the advertisement at find(), left out when it is not determined. `findMs` is the
  // duration of the find() that returned it. On a BLE_NO_MFR_DATA line the shape of the
  // advertisement is added too (see advertisementShape): flags and a count, no text.
  _logAdvertisement(adv, probe, count, started, code, state, ageMs, findMs) {
    const data = adv.manufacturerData;
    const fields = {
      step: 'find', rssi: probe.rssi, ms: Date.now() - started, count, state, bytes: data instanceof Uint8Array ? data.length : 0,
    };
    if (code) fields.code = code;
    if (ageMs !== null && ageMs !== undefined) fields.ageMs = ageMs;
    if (Number.isFinite(findMs)) fields.findMs = findMs;
    if (code === 'BLE_NO_MFR_DATA') Object.assign(fields, advertisementShape(adv));
    this._log('advertisement', fields);
  }

  // A connect is dead when it timed out or a session ended under it (abandoned),
  // or when close() was called after it was asked for (another generation).
  _isLive(attempt) {
    return !attempt.abandoned && attempt.gen === this._gen;
  }

  _assertLive(attempt) {
    if (!this._isLive(attempt)) throw new BleError('BLE_DISCONNECTED', 'connect', 'Closed while connecting');
  }

  /**
   * Look at the characteristics before anything is written.
   *  - One that is needed but not offered is BLE_MISSING_CHAR (logged as
   *    state=missing). It comes first: a partial discovery is retryable, a
   *    no-go would stop the retries.
   *  - Homey cannot write without response (Athom #459): a characteristic that
   *    needs a write but only offers that is BLE_WRITE_NOT_PERMITTED.
   *  - The format of the properties on Homey is unknown (plan O2) and the list
   *    can be undefined (Athom #427): an empty or missing list is skipped and
   *    logged as state=skipped.
   * The properties of each characteristic go into `probe.properties` as words, or
   * 'missing' or 'unknown', before anything can be thrown.
   */
  async _preflight(peripheral, probe = this._probe) {
    // Unfiltered discovery: how Homey matches a filter is not documented, and the base
    // check is ours. The service is the one with the 16-bit id of SERVICE_UUID, on the
    // Jura base first, then on the Bluetooth base, then as a short form. Of those,
    // the first one that offers all four needed characteristics; when none does,
    // the first one.
    const listed = await peripheral.discoverServices();
    const services = Array.isArray(listed) ? listed : [];
    const wantedService = uuid16(SERVICE_UUID).id;
    const candidates = [];
    for (const base of ['jura', 'bluetooth', 'short']) {
      for (const service of services) {
        const id = service ? uuid16(service.uuid) : null;
        if (id !== null && id.id === wantedService && id.base === base) candidates.push({ service, base });
      }
    }
    const charOf = (list, uuid) => {
      const id = uuid16(uuid).id;
      return list.find((c) => {
        const found = c ? uuid16(c.uuid) : null;
        return found !== null && found.id === id;
      });
    };
    let chosen = null;
    let found = [];
    for (const candidate of candidates) {
      const chars = await candidate.service.discoverCharacteristics();
      const list = Array.isArray(chars) ? chars : [];
      if (chosen === null) {
        chosen = candidate;
        found = list;
      }
      if (NEEDED.every(([uuid]) => charOf(list, uuid))) {
        chosen = candidate;
        found = list;
        break;
      }
    }
    if (chosen === null) {
      for (const name of Object.keys(CHAR)) probe.properties[name] = 'missing';
      probe.preflight = true;
      this._log('preflight', { step: 'preflight', count: services.length, state: 'noservice' });
      throw new BleError('BLE_MISSING_CHAR', 'preflight', `${NEEDED.length} needed characteristic(s) not offered`);
    }
    let skipped = 0;
    let missing = 0;
    let writeBlocked = false;
    const probed = {};
    for (const [uuid, needsWrite] of NEEDED) {
      const char = charOf(found, uuid);
      const props = char && Array.isArray(char.properties) ? char.properties.map(propName) : [];
      if (!char) missing += 1;
      else if (props.length === 0) skipped += 1;
      else if (needsWrite && !props.includes('write') && props.includes('writewithoutresponse')) writeBlocked = true;
      const name = Object.keys(CHAR).find((k) => CHAR[k] === uuid);
      if (!char) probed[name] = 'missing';
      else if (props.length === 0) probed[name] = 'unknown';
      else {
        const words = new Set(props.map((p) => (Object.prototype.hasOwnProperty.call(PROBE_PROPERTY_WORDS, p) ? PROBE_PROPERTY_WORDS[p] : 'other')));
        probed[name] = PROBE_PROPERTY_ORDER.filter((word) => words.has(word));
      }
    }
    probe.properties = probed;
    probe.preflight = true;
    if (skipped > 0) this._log('preflight', { step: 'preflight', state: 'skipped', count: skipped });
    if (missing > 0) {
      this._log('preflight', { step: 'preflight', state: 'missing', count: missing });
      throw new BleError('BLE_MISSING_CHAR', 'preflight', `${missing} needed characteristic(s) not offered`);
    }
    if (writeBlocked) {
      throw new BleError('BLE_WRITE_NOT_PERMITTED', 'preflight', 'The characteristic only offers write without response');
    }
    const gatt = { service: normalizeUuid(chosen.service.uuid), base: chosen.base };
    for (const name of Object.keys(CHAR)) gatt[name] = normalizeUuid(charOf(found, CHAR[name]).uuid);
    return gatt;
  }

  /**
   * End the session, and cancel every connect() that was called before this.
   * Safe to call twice, and at any moment: also while a connect is running or
   * waits in the queue (that one then gives up) or after the peripheral
   * dropped. A failing or hanging disconnect is counted and logged, not thrown.
   */
  async close() {
    this._gen += 1;
    this._stopHeartbeat(); // synchronous, before any await: no heartbeat is planned after close()
    return this._closeSession();
  }

  // The same, without cancelling a connect() that waits: for the failure paths,
  // the disconnect event and the start of a connect. The timer of a running
  // operation is not touched here: it clears itself when that operation ends,
  // so a hung operation still gets its timeout.
  async _closeSession() {
    this._stopHeartbeat(); // first, and before any await
    this._wakeWaits(); // the same: a sequence that waits ends now and leaves no timer. close() comes through here too
    const peripheral = this.#peripheral;
    if (this._attempt) this._attempt.abandoned = true;
    this.#peripheral = null;
    this.#key = null;
    this.#gatt = null;
    if (!peripheral) return;
    this._session += 1; // the session is over: the jobs that were planned in it are refused from now on
    if (!this.lastCloseReason) this.lastCloseReason = new BleError('BLE_DISCONNECTED', 'close', 'Closed by the client');
    const disconnecting = this._disconnect(peripheral); // first: the disconnect is asked for whatever else fails
    try {
      peripheral.removeListener('disconnect', this._onDisconnect);
    } catch {
      // the emitter is the stack's, not ours
    }
    await disconnecting;
  }

  // Ask for the disconnect. A failing or hanging one leaves a trace (counter
  // and log line) and is never thrown.
  async _disconnect(peripheral) {
    try {
      await this._withTimeout(() => peripheral.disconnect(), this._timeouts.close, 'close');
    } catch (err) {
      this._stats.closeFailures += 1;
      this._log('close', { step: 'close', state: err && err.code === 'BLE_TIMEOUT' ? 'timeout' : 'failed' });
    }
  }

  /** The error to throw: classified, remembered as the first cause, and the session is closed. */
  async _fail(err, step, attempt) {
    const failure = classifyBleError(err, step);
    if (failure.code === 'BLE_TIMEOUT') this._stats.timeouts += 1;
    if (!this.lastCloseReason) this.lastCloseReason = failure;
    const fields = { step: failure.step || step, code: failure.code };
    // Only connect() passes `attempt`: the rssi and the find duration of the last advertisement it read.
    if (attempt) {
      if (Number.isFinite(attempt.rssi)) fields.rssi = attempt.rssi;
      if (Number.isFinite(attempt.findMs)) fields.findMs = attempt.findMs;
    }
    // The text only when the code says nothing, or for a timeout or a disconnect at step connect. It
    // is redacted already (BleError does that), and bleEvent redacts it strictly and only then cuts
    // it (plan F2): not cut here, before that.
    const atConnect = fields.step === 'connect' && (failure.code === 'BLE_TIMEOUT' || failure.code === 'BLE_DISCONNECTED');
    if (failure.code === 'BLE_UNKNOWN' || atConnect) fields.detail = failure.message;
    this._log('failed', fields);
    await this._closeSession();
    return failure;
  }

  /**
   * Run `fn` when the job that runs now, and the jobs that wait before it, have
   * ended. At most one job runs at a time: the pump below starts the next one
   * when the one before it has settled, whether it succeeded or failed.
   * `front` puts the job before the jobs that wait (the heartbeat); it never
   * interrupts the job that runs.
   * @param {Function} fn
   * @param {{front?: boolean}} [opts]
   */
  _enqueue(fn, { front = false } = {}) {
    return new Promise((resolve, reject) => {
      const job = { fn, resolve, reject };
      if (front) this._jobs.unshift(job);
      else this._jobs.push(job);
      this._pump();
    });
  }

  // `fn` starts a microtask later, never inside the call that planned it.
  _pump() {
    if (this._busy || this._jobs.length === 0) return;
    this._busy = true;
    const job = this._jobs.shift();
    Promise.resolve()
      .then(() => job.fn())
      .then(job.resolve, job.reject)
      .then(() => {
        this._busy = false;
        this._pump();
      });
  }

  /**
   * One GATT operation, through the queue, with its own timeout. `fn` gets
   * the peripheral. Any failure closes the session before it is thrown. The
   * job belongs to the session it is planned in: when that session is over by
   * the time the job runs, it is refused with BLE_DISCONNECTED, without a
   * count and without closing the session that is live now.
   *
   * `session` is that session. By default it is the one at planning time (the
   * default is evaluated when the job is planned). A sequence of steps passes the
   * one it took at its start, so that every step is refused when the session
   * changed, and not only the steps that were planned after the change.
   */
  _gatt(fn, timeoutMs = this._timeouts.gatt, session = this._session) {
    // At planning time, not when it runs: a longer timeout would break the
    // budget of the heartbeat (see DEFAULT_HEARTBEAT_MS). No silent clamp.
    if (!(timeoutMs <= this._timeouts.gatt)) {
      throw new RangeError(`GATT timeout ${timeoutMs} ms is above the limit of ${this._timeouts.gatt} ms`);
    }
    return this._enqueue(async () => {
      if (session !== this._session) throw new BleError('BLE_DISCONNECTED', 'gatt', 'The session this was planned for has ended');
      const peripheral = this.#peripheral;
      const gatt = this.#gatt;
      this._stats.gattOps += 1;
      try {
        if (!peripheral || !gatt) throw new BleError('BLE_DISCONNECTED', 'gatt', 'Not connected');
        return await this._withTimeout(() => fn(peripheral, gatt), timeoutMs, 'gatt');
      } catch (err) {
        this._stats.gattErrors += 1;
        throw await this._fail(err, 'gatt');
      }
    });
  }

  // The heartbeat state of one session. `lastStartAt` is the start of the last
  // write that succeeded, or the moment the link came up. `missed` is the number of
  // tolerated misses in a row, `retry` the timer of the quick retry after the first one.
  // `first` is true until the first write has succeeded: that gap is not a heartbeat gap.
  _newHeartbeat(linkUpAt) {
    return {
      session: this._session, timer: null, lastStartAt: linkUpAt, waiting: false, retry: null, missed: 0, first: true,
    };
  }

  /**
   * Start the timer of the heartbeat of the session that is live now: every
   * heartbeatMs a heartbeat job is planned. Called once per connect, after the
   * first heartbeat and the last liveness check. The timer is the injected one
   * and sets itself again at each tick.
   *
   * The ticks count from the START of the first write, not from its end: the
   * first tick comes heartbeatMs after that start, so the time the write took
   * (up to the heartbeat timeout) is taken off the first delay. Otherwise the
   * first gap would be that time longer than the budget allows.
   */
  _startHeartbeat(hb) {
    this._stopHeartbeat();
    this.#hb = hb;
    const tick = () => {
      if (this.#hb !== hb) return; // stopped: a tick that was already on its way does nothing
      hb.timer = this._setTimer(tick, this._heartbeatMs);
      this._planHeartbeat(hb);
    };
    // hb.lastStartAt is the start of the first write here; the same clock as _writeHeartbeat
    hb.timer = this._setTimer(tick, Math.max(0, this._heartbeatMs - (Date.now() - hb.lastStartAt)));
  }

  // Synchronous, and safe to call at any moment, also twice.
  _stopHeartbeat() {
    const hb = this.#hb;
    if (!hb) return;
    this.#hb = null;
    this._clearTimer(hb.timer);
    if (hb.retry !== null) {
      this._clearTimer(hb.retry);
      hb.retry = null;
    }
  }

  // One heartbeat waits at a time: a tick while one waits is the same heartbeat.
  // A tick while one runs plans the next one: it waits behind the running one.
  _planHeartbeat(hb) {
    if (hb.waiting) return;
    hb.waiting = true;
    this._enqueue(() => this._heartbeatJob(hb), { front: true }).catch(() => {
      // a failure has closed the session and is in lastCloseReason; a refusal is silent
    });
  }

  // The heartbeat of the timer. It is not a counted GATT operation (heartbeats
  // has its own counter), but a failure ends the session like any other. #key is
  // read here, inside the job, and never earlier. A write that fails after its
  // session ended is refused quietly (BLE_DISCONNECTED), without a failure line.
  async _heartbeatJob(hb) {
    hb.waiting = false; // it runs now, so the next tick may plan another one
    if (this.#hb !== hb || hb.session !== this._session) {
      throw new BleError('BLE_DISCONNECTED', 'heartbeat', 'The session this was planned for has ended');
    }
    const peripheral = this.#peripheral;
    const key = this.#key;
    const gatt = this.#gatt;
    try {
      if (!peripheral || key === null || !gatt) throw new BleError('BLE_DISCONNECTED', 'heartbeat', 'Not connected');
      await this._writeHeartbeat(hb, peripheral, key, gatt);
      hb.missed = 0;
      if (hb.retry !== null) {
        this._clearTimer(hb.retry);
        hb.retry = null;
      }
    } catch (err) {
      // The session ended while this write ran: its end is logged and counted already,
      // so this failure is refused like a heartbeat planned for an ended session.
      if (this.#hb !== hb || hb.session !== this._session) {
        throw new BleError('BLE_DISCONNECTED', 'heartbeat', 'The session this was planned for has ended');
      }
      const failure = classifyBleError(err, 'heartbeat');
      // A miss: a timeout or a GATT error, the session is still the live one, and the
      // failure ends less than HEARTBEAT_MISS_LIMIT_MS after the start of the last good
      // heartbeat. Written so that a clock that stepped back, or NaN, fails it too.
      const elapsed = Date.now() - hb.lastStartAt;
      if (HEARTBEAT_TOLERATED.has(failure.code) && this.#hb === hb && hb.session === this._session
        && elapsed >= 0 && elapsed < HEARTBEAT_MISS_LIMIT_MS) {
        this._stats.hbMissed += 1;
        hb.missed += 1;
        const fields = {
          step: 'heartbeat', code: failure.code, ms: elapsed, count: hb.missed,
        };
        if (failure.code === 'BLE_UNKNOWN') fields.detail = failure.message;
        this._log('missed', fields);
        if (hb.missed === 1) {
          if (hb.retry !== null) this._clearTimer(hb.retry);
          hb.retry = this._setTimer(() => {
            hb.retry = null;
            if (this.#hb === hb) this._planHeartbeat(hb);
          }, HEARTBEAT_RETRY_MS);
        }
        return;
      }
      throw await this._fail(err, 'heartbeat');
    }
  }

  // Write one heartbeat, with the heartbeat timeout, and count it. The gap is
  // measured from START to START: the time stamp is taken before the write.
  async _writeHeartbeat(hb, peripheral, key, gatt) {
    const startedAt = Date.now();
    await this._withTimeout(
      () => peripheral.write(gatt.service, gatt.pMode, encodeWithKey(HEARTBEAT_FRAME, key)),
      this._timeouts.heartbeat,
      'heartbeat',
    );
    this._stats.heartbeats += 1;
    // hb.first: the first write of a session. Its gap counts from link-up and is not part of
    // hbMaxGapMs, which is the running heartbeat only (see discoveryMs and hbWriteMs).
    if (hb.first) hb.first = false;
    else this._stats.hbMaxGapMs = Math.max(this._stats.hbMaxGapMs, startedAt - hb.lastStartAt);
    hb.lastStartAt = startedAt;
  }

  /** The raw bytes of one characteristic of the Jura service. `session`: see _gatt. */
  _readRaw(charUuid, timeoutMs, session) {
    return this._gatt((peripheral, gatt) => {
      // The characteristic as the peripheral reported it, when it is one of ours.
      const id = uuid16(charUuid);
      const name = id === null ? undefined : Object.keys(CHAR).find((k) => uuid16(CHAR[k]).id === id.id);
      return peripheral.read(gatt.service, name === undefined ? normalizeUuid(charUuid) : gatt[name]);
    }, timeoutMs, session);
  }

  // Rejects with a BLE_TIMEOUT error after `timeoutMs`. `fn` keeps running
  // after that; its late result or error is ignored (the race has a handler).
  _withTimeout(fn, timeoutMs, step) {
    let timer;
    const timeout = new Promise((resolve, reject) => {
      timer = this._setTimer(() => {
        reject(Object.assign(new Error(`${step} timed out after ${timeoutMs} ms`), { code: 'BLE_TIMEOUT' }));
      }, timeoutMs);
    });
    return Promise.race([(async () => fn())(), timeout]).finally(() => this._clearTimer(timer));
  }

  _log(name, fields) {
    if (!this._logger) return;
    try {
      this._logger(bleEvent(name, fields));
    } catch {
      // a broken logger must not break the connection
    }
  }

  /**
   * The machine status: one read of the Machine Status characteristic, decoded
   * with the key of the session and turned into named alerts by the same decoder
   * as the WiFi client (decodeAlertBits with this.profile). The result has the
   * shape of MachineStatus.parse: raw, rawHex, activeAlerts, errors, info,
   * process. `raw` is a copy of the alarm bytes without the key byte; it shares
   * no memory with the decoded buffer, which still has the key on byte 0.
   *
   * One GATT step, and the decoding is part of it: #key is read when the job
   * runs, and a reply that does not decode (BLE_KEY_MISMATCH) fails like every
   * other GATT error: counted, and the session is closed. No log line on success.
   *
   * Contract: `await connect()` first. Without a session this rejects with
   * BLE_DISCONNECTED (the path of _gatt). `timeoutMs` is at most the gatt
   * timeout: a higher one rejects with a RangeError when it is planned, and then
   * there is no GATT operation and the session stays open.
   * @param {number} [timeoutMs]
   * @returns {Promise<{raw: Buffer, rawHex: string, activeAlerts: string[], errors: string[], info: string[], process: string[]}>}
   */
  async readStatus(timeoutMs = this._timeouts.gatt) {
    return this._gatt(async (peripheral, gatt) => {
      const key = this.#key; // here, inside the job, and never earlier
      const raw = await peripheral.read(gatt.service, gatt.status);
      const alarmBytes = decodeKeyed(raw, key);
      // A copy: alarmBytes is a view on the decoded buffer, which has the key on byte 0.
      // Buffer.alloc, not Buffer.from: that one is cut from the shared pool, which
      // also holds the plain heartbeat frame with the key (raw.buffer would show it).
      const copy = Buffer.alloc(alarmBytes.length);
      alarmBytes.copy(copy);
      return decodeAlertBits(copy, this.profile);
    }, timeoutMs);
  }

  /**
   * The maintenance percentages: cleaning, filter change and descale, read with
   * the statistics sequence of _readStats in mode 8. The mode is an assumption
   * (plan O6): that it follows the order of the WiFi @TG:C0 reply is not measured.
   * The result has the shape of the WiFi MaintenancePercent.parse: each value is 0
   * to 100, or 255 (0xFF) when the machine does not track that type, and it stays
   * 255. `raw` holds bytes 0 to 2 of the decoded data in a memory of its own
   * (Buffer.alloc and copy, as in readStatus), `rawHex` is the same in upper case.
   * On success one `stats` log line (see _logStats).
   *
   * Contract and errors: see _readStats. `timeoutMs` is the deadline of the whole
   * sequence, not a GATT timeout. Two answers are refused as valid but unusable, with the
   * session open and no GATT error (like BLE_STATS_UNSUPPORTED): data that starts with the
   * key byte is BLE_STATS_KEYED (see _runStats), and a percentage that is not 0 to 100 or
   * 255 refuses the whole triple with BLE_STATS_INVALID and a `stats` line with
   * state=invalid.
   * @param {number} [timeoutMs]  default: timeouts.stats
   * @returns {Promise<{cleaning: number, filterChange: number, descale: number, raw: Buffer, rawHex: string}>}
   */
  async readMaintenancePercent(timeoutMs) {
    const { data, polls, ms } = await this._readStats(STATS_MODE_MAINTENANCE, timeoutMs);
    const raw = Buffer.alloc(3);
    data.copy(raw, 0, 0, 3);
    // Plan X3: each percentage is 0 to 100 or 255, or the whole triple is refused. A valid
    // answer, not a GATT failure: the session stays open and nothing is counted.
    if (!raw.every((p) => p <= MAINTENANCE_MAX_PERCENT || p === MAINTENANCE_NOT_TRACKED)) {
      this._logStats(STATS_MODE_MAINTENANCE, polls, ms, 'invalid');
      throw new BleError('BLE_STATS_INVALID', 'stats', 'A maintenance percentage is out of range');
    }
    this._logStats(STATS_MODE_MAINTENANCE, polls, ms, null, data.length);
    return {
      cleaning: raw[0],
      filterChange: raw[1],
      descale: raw[2],
      raw,
      rawHex: raw.toString('hex').toUpperCase(),
    };
  }

  /**
   * The total number of brews, read with the statistics sequence of _readStats in
   * mode 1: the first 3 bytes of the data, big-endian (AlexxIT device.py lines 225
   * to 236). AlexxIT counts 0xFFFF as 0. This does not: a total of 0xFFFF or
   * 0xFFFFFF means that the machine does not keep one, and a 0 would show a wrong
   * value, so it rejects with BLE_STATS_UNTRACKED. That is a valid answer, not a
   * GATT failure: the session stays open, nothing is counted as an error, and the
   * `stats` log line says state=untracked instead of the success line. A device
   * leaves the capability as it was, as with the WiFi `@TR:00`. On success one
   * `stats` log line (see _logStats).
   *
   * Contract and errors: see _readStats. `timeoutMs` is the deadline of the whole
   * sequence, not a GATT timeout.
   * @param {number} [timeoutMs]  default: timeouts.stats
   * @returns {Promise<number>}
   */
  async readTotalBrewCount(timeoutMs) {
    const { data, polls, ms } = await this._readStats(STATS_MODE_TOTAL, timeoutMs);
    const total = data.readUIntBE(0, 3);
    if (total === 0xffff || total === 0xffffff) {
      this._logStats(STATS_MODE_TOTAL, polls, ms, 'untracked');
      throw new BleError('BLE_STATS_UNTRACKED', 'stats', 'The machine does not keep a brew total (the counter is not tracked)');
    }
    this._logStats(STATS_MODE_TOTAL, polls, ms, null, data.length);
    return total;
  }

  /**
   * One statistics sequence (AlexxIT client.py read_statistics_data): write the
   * command for `mode` to the statistics command characteristic, wait
   * timeouts.statsFirstPoll, poll that characteristic until byte 1 is not 225, read
   * the statistics data and decode all of it with the key (no key byte in it).
   * Resolves with `{data, polls, ms}`: the decoded data (at least 3 bytes, a Buffer
   * of its own), the number of polls and the duration of the sequence. The public
   * methods check the answer and write the success line.
   *
   * Every GATT step is its own queue item (write, each poll, the data), each
   * within timeouts.gatt. The waits (statsFirstPoll after the write, statsPoll
   * between two polls) are outside the queue, on the injected timer: heartbeats and
   * status reads go through them. Nothing waits or loops inside a job, and no job
   * plans another.
   *
   * `timeoutMs` is the deadline of the whole sequence, counted from the moment it
   * starts to run (not from the moment it waits for another sequence). It is
   * checked before every poll is planned: once it has passed, no new poll is
   * planned. A poll that is planned or running is finished, and when it says ready
   * the data is read whatever the time. The waits are cut short at the deadline. So
   * a sequence lasts at most `timeoutMs`, plus the time a step waits in the queue
   * behind other jobs, plus two GATT steps (timeouts.gatt: the last poll and the
   * read of the data), plus timeouts.close when it fails and the session is closed.
   * `timeoutMs` may be above the gatt limit: it is not a GATT timeout. Not a
   * positive, finite number: a RangeError, and nothing happens.
   *
   * Two sequences never run at the same time: they write the same command
   * characteristic. They are chained, next to the GATT queue, in the order they
   * were asked for. A sequence that fails does not hold up the next one.
   *
   * The session: the sequence takes this._session when it is asked for, passes
   * it to every step (_gatt refuses a step of another session) and checks it
   * before every poll is planned, right after the write of the command and right
   * after every poll, so before every wait and before the ready test. A session
   * that ended gives BLE_DISCONNECTED, without _fail and without a count, and the
   * session that is live now is left alone. close() or any other end of the
   * session wakes a wait at once, and no timer is left.
   *
   * Errors:
   *  - BLE_STATS_NOT_READY through _fail (the session is closed): no ready poll
   *    before the deadline, or data of fewer than 3 bytes. The second is found in
   *    the data job itself, so it is a counted GATT error, as BLE_KEY_MISMATCH is
   *    in readStatus.
   *  - BLE_STATS_KEYED (maintenance only): the decoded data starts with the key byte
   *    (plan O6). Judged in the data job, where the key is, but thrown after it: a valid
   *    answer, so not through _fail, the session stays open, it is not a GATT error, and
   *    the caller gets no values. The log line says state=keyed, the probe keyByte.
   *  - BLE_STATS_UNSUPPORTED: byte 0 of a raw poll is 0x0E, the answer of the
   *    machine to a command it does not accept (Jutta-Proto README). A valid
   *    answer, so not through _fail: the session stays open, it is not a GATT
   *    error, and no data is read. Whether to ask again is for the caller.
   *  - A GATT error is the error of _gatt.
   * Log lines: see _logStats. This method writes the lines for the outcomes that
   * are not a success and that it finds itself (notready, unsupported, invalid);
   * the success line and untracked are written by the public methods, after their
   * own check of the answer. No line per poll.
   *
   * Contract: `await connect()` first, as for every read.
   * @param {number} mode  1 (total) or 8 (maintenance, plan O6)
   * @param {number} [timeoutMs]  default: timeouts.stats
   * @returns {Promise<{data: Buffer, polls: number, ms: number}>}
   */
  async _readStats(mode, timeoutMs = this._timeouts.stats) {
    if (!(Number.isFinite(timeoutMs) && timeoutMs > 0)) {
      throw new RangeError(`The statistics deadline must be a positive number of ms, got ${timeoutMs}`);
    }
    // Taken now, when the sequence is asked for, like a job that is planned: a
    // sequence that waits for another one is for the session of that moment.
    const session = this._session;
    const run = this._statsChain.then(() => this._runStats(mode, timeoutMs, session));
    this._statsChain = run.catch(() => {}); // the next sequence does not care how this one ended
    return run;
  }

  async _runStats(mode, timeoutMs, session) {
    this._stats.statsRuns += 1;
    const started = Date.now();
    const deadline = started + timeoutMs;
    let polls = 0;
    // Before a poll is planned: the session first (a refusal), then the time (a
    // failure). A wait that the end of the session cut short can have passed the
    // deadline too: the answer is then BLE_DISCONNECTED. The check and the _fail
    // are one synchronous step: nothing can end the session between them.
    const beforePoll = async () => {
      this._assertStatsSession(session);
      if (Date.now() >= deadline) {
        this._logStats(mode, polls, Date.now() - started, 'notready');
        throw await this._fail(new BleError('BLE_STATS_NOT_READY', 'stats', `The statistics were not ready within ${timeoutMs} ms`), 'stats');
      }
    };

    this._assertStatsSession(session);
    const rec = this._probeSequence(mode);
    await this._gatt(async (peripheral, gatt) => {
      const key = this.#key; // here, inside the job, and never earlier
      await peripheral.write(gatt.service, gatt.statsCommand, encodeWithKey(statsCommand(mode), key));
    }, undefined, session);
    this._assertStatsSession(session); // right after the write, before the first wait: a session that ended while it ran has woken the waits already

    // Until statsFirstPoll has passed the dongle may still show the state of the
    // previous result, which reads as ready: do not look yet. Cut short at the deadline.
    const first = deadline - Date.now();
    if (first > 0) await this._statsWait(Math.min(this._timeouts.statsFirstPoll, first));

    for (;;) {
      await beforePoll();
      let flags = null;
      const raw = await this._gatt(async (peripheral, gatt) => {
        const key = this.#key; // here, inside the job, and never earlier
        const reply = await peripheral.read(gatt.service, gatt.statsCommand);
        flags = pollFlags(reply, key); // four booleans: the bytes and the key stay in this job
        return reply;
      }, undefined, session);
      this._assertStatsSession(session); // right after the read: before the ready test, and before a wait that nobody would wake
      polls += 1;
      this._stats.statsPolls += 1;
      // The probe: the booleans of the first and of the last poll, and whether the first one was ready.
      rec.polls = polls;
      rec.ms = Date.now() - started;
      if (polls === 1) {
        rec.first = flags;
        rec.firstPollReady = !(raw && raw.length >= 1 && raw[0] === STATS_INVALID) && Boolean(raw && raw.length >= 2 && raw[1] !== STATS_BUSY);
      }
      rec.last = flags;
      // The raw bytes, never decoded. Byte 0 first: 0x0E is "invalid command", also when byte 1 looks ready.
      if (raw && raw.length >= 1 && raw[0] === STATS_INVALID) {
        this._logStats(mode, polls, Date.now() - started, 'unsupported');
        throw new BleError('BLE_STATS_UNSUPPORTED', 'stats', 'The machine answered that it does not support this statistics request');
      }
      // A buffer shorter than 2 bytes has no byte 1: not ready.
      if (raw && raw.length >= 2 && raw[1] !== STATS_BUSY) break;
      const left = deadline - Date.now();
      if (left > 0) await this._statsWait(Math.min(this._timeouts.statsPoll, left)); // cut short at the deadline
    }

    // No check of the time here: a poll that said ready is always followed by the read.
    let keyed = false;
    const data = await this._gatt(async (peripheral, gatt) => {
      const key = this.#key; // here, inside the job, and never earlier
      const reply = await peripheral.read(gatt.service, gatt.statsData);
      const decoded = encdec(reply, key); // the whole buffer: unlike the other messages it has no key byte
      rec.bytes = decoded.length;
      if (decoded.length < STATS_MIN_BYTES) {
        // In the job, so it is a counted GATT error that closes the session (_gatt), like BLE_KEY_MISMATCH in readStatus.
        this._logStats(mode, polls, Date.now() - started, 'invalid');
        throw new BleError('BLE_STATS_NOT_READY', 'stats', `The statistics data is ${decoded.length} byte(s), ${STATS_MIN_BYTES} are needed`);
      }
      // Plan O6 and X3: maintenance data that starts with the key byte. The percentages would
      // then be read one place off, and the first one would be the key. Only a boolean leaves
      // this job; the answer is judged below, outside it, so it is no GATT error.
      keyed = mode === STATS_MODE_MAINTENANCE && decoded[0] === key;
      return decoded;
    }, undefined, session);
    if (keyed) {
      rec.keyByte = true;
      this._logStats(mode, polls, Date.now() - started, 'keyed');
      throw new BleError('BLE_STATS_KEYED', 'stats', 'The maintenance data starts with a byte that belongs to the connection');
    }
    return { data, polls, ms: Date.now() - started };
  }

  // A sequence of another session than the live one is refused, not failed.
  _assertStatsSession(session) {
    if (session !== this._session) {
      throw new BleError('BLE_DISCONNECTED', 'stats', 'The session this was planned for has ended');
    }
  }

  /**
   * One `stats` line per outcome of a sequence, numbers and fixed words only, never
   * bytes. A success: step, mode, count (the polls), ms and bytes (the length of the
   * data). Anything else has a `state` instead of `bytes`: notready (the deadline),
   * untracked (the machine does not keep this counter), unsupported (invalid
   * command) or invalid (data that is too short), with mode, count and ms. The
   * `failed` line of _fail is a separate line, written after it where there is one.
   * @param {number} mode
   * @param {number} polls
   * @param {number} ms
   * @param {string|null} state  null for a success
   * @param {number} [bytes]
   */
  _logStats(mode, polls, ms, state, bytes) {
    const fields = {
      step: 'stats', mode, count: polls, ms,
    };
    if (state === null) fields.bytes = bytes;
    else fields.state = state;
    this._probeOutcome(mode, state, polls, ms);
    this._log('stats', fields);
  }

  // The probe record of a statistics sequence that begins now, on the probe of the
  // session that is live. The state stays 'failed' until an outcome is logged (see
  // _logStats): a GATT error, a timeout or a lost link is not an outcome of its own.
  _probeSequence(mode) {
    const rec = {
      mode, state: 'failed', polls: 0, ms: null, bytes: null, firstPollReady: false, keyByte: false, first: null, last: null,
    };
    this._probe.stats.push(rec);
    return rec;
  }

  // The outcome that _logStats writes as a line is also the state of the probe record.
  // Sequences never overlap and an outcome is logged when its sequence ends, so it
  // belongs to the last record of that mode.
  _probeOutcome(mode, state, polls, ms) {
    const stats = this._probe.stats;
    for (let i = stats.length - 1; i >= 0; i--) {
      if (stats[i].mode !== mode) continue;
      stats[i].state = state === null ? 'ok' : state;
      stats[i].polls = polls;
      stats[i].ms = ms;
      return;
    }
  }

  // A wait of a sequence (after the write, or between two polls) or the pause before
  // the second find() of a connect: on the injected timer, outside the queue. It ends
  // when the time is up, or at once when the session ends (_wakeWaits).
  _statsWait(ms) {
    return new Promise((resolve) => {
      const wait = { timer: null, resolve };
      wait.timer = this._setTimer(() => {
        this.#waits.delete(wait);
        resolve();
      }, ms);
      this.#waits.add(wait);
    });
  }

  // Synchronous, and safe to call at any moment: every pending wait loses its timer
  // and ends. The sequence that waited sees that its session is over.
  _wakeWaits() {
    const waits = [...this.#waits];
    this.#waits.clear();
    for (const wait of waits) {
      this._clearTimer(wait.timer);
      wait.resolve();
    }
  }

  /**
   * Counters since the previous call, for the device's health line. Numbers
   * only, nothing that belongs to the connection. They start over after the call.
   * `hbMissed` is the number of heartbeat writes that failed and were tolerated.
   * `statsPolls` is the number of polls for "ready" that answered (each is a GATT
   * operation too, so it is in `gattOps` as well; a read that fails, or that answers
   * after the session has ended, is not one), `statsRuns` the number of statistics
   * sequences that began, also those that were refused at once.
   * @returns {{connects: number, gattOps: number, gattErrors: number, timeouts: number, closeFailures: number, lateConnects: number, heartbeats: number, hbMissed: number, hbMaxGapMs: number, statsPolls: number, statsRuns: number}}
   */
  takeStats() {
    const stats = this._stats;
    this._stats = newStats();
    return stats;
  }

  /**
   * The probe of the last session (the one of the last connect(), also when it
   * failed after the link came up), and a fresh one after it: the measurement report
   * of plan S14. Only booleans, numbers and fixed words, nothing that belongs to the
   * connection: no key, no bytes, no uuid, no address.
   *  - `properties`: per characteristic (status, pMode, statsCommand, statsData) the
   *    properties it offers as words (read, write, writeWithoutResponse, notify,
   *    indicate, other), or 'missing' (not offered) or 'unknown' (no list, plan O2).
   *  - `preflight`: true once the preflight has filled in `properties`, also when it then
   *    threw (so a connect that failed at the first heartbeat has them).
   *  - `rssi` and `connectMs`: the signal strength in the advertisement (set right after
   *    find(), so a connect that fails later has it) and the time connect() took until
   *    the first heartbeat was written (null when it did not get that far).
   *  - `stats`: one record per statistics sequence of the session, in the order they
   *    ran: `mode`, `state` (ok, notready, untracked, unsupported, invalid, keyed, or
   *    failed for a GATT error, a timeout or a lost link), `polls`, `ms`, `bytes` (the
   *    length of the decoded data, or null), `firstPollReady`, `keyByte` (true when the
   *    decoded maintenance data started with the key byte, plan O6; false otherwise), and for the first and the last
   *    poll (`first`, `last`, null without a poll) the booleans rawB0is0E, rawB1isE1,
   *    decB0is0E and decB1is00: is byte 0 / byte 1 of the raw reply 0x0E / 0xE1 and
   *    of the decoded reply 0x0E / 0x00 (plan O4).
   * @returns {{properties: Object<string, string[]|string>, preflight: boolean, rssi: number|null, connectMs: number|null, stats: object[]}}
   */
  takeProbe() {
    const probe = this._probe;
    this._probe = newProbe();
    return probe;
  }
}

module.exports = { BleClient };
