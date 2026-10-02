'use strict';

/**
 * Bluetooth transport for the Jura Smart Connect ("TT214H BlueFrog"), the
 * counterpart of JuraClient for the contract in lib/transport.js. One session
 * per poll (plan A2): find, connect, a preflight on the characteristics, GATT
 * operations one at a time, close.
 *
 * Facts from AlexxIT/Jura (MIT, https://github.com/AlexxIT/Jura): the
 * characteristic UUIDs (custom_components/jura/core/client.py, lines 22 to
 * 29), and the service UUID (issue #52). Issue #74 is the lesson behind
 * _fail: a failed read left the connection open and the leak killed the host.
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
 *    close the session that is live now.
 *  - A heartbeat keeps the dongle from dropping the link (about 20 s without
 *    one, plan: at most 9 s between two): [key, 0x7F, 0x80] on P Mode, as
 *    AlexxIT client.py lines 94 to 110 and encrypt() lines 219 to 222. The
 *    first one is part of connect(): written right after the preflight, and a
 *    failing one is a failure of connect(). The timer for the next ones starts
 *    after the last liveness check of a connect and stops, synchronously, in
 *    close() and in _closeSession().
 *  - The key from the advertisement lives only in the private field #key: not
 *    in a return value, an error, a log line, JSON or util.inspect. Log lines
 *    come from bleEvent, which has an allowlist of fields.
 */

const { BleError, classifyBleError } = require('./bleErrors');
const { bleEvent } = require('./bleLog');
const { clipText } = require('./frameLog');
const { normalizeUuid, parseManufacturerData } = require('./bleAdvertisement');
const { encodeWithKey, decodeKeyed } = require('./bleCipher');
const { decodeAlertBits } = require('./statusBits');

// Written with dashes here; every UUID that goes to Homey passes normalizeUuid
// first: 32 hex characters, lower case, no dashes, the form that is proven there.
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
// timeout of the write of one heartbeat.
const DEFAULT_TIMEOUTS = {
  connect: 15000, gatt: 3000, close: 3000, heartbeat: 1000,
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
// what hbMaxGapMs measures. It holds for the first gap too, because the first
// tick counts from the START of the first write (see _startHeartbeat).
// The constructor refuses a sum above the budget, and a heartbeatMs below gatt:
// the heartbeat goes in front of the waiting jobs, so a period shorter than one
// write keeps the other jobs waiting for ever.
// Not covered: the gap from the moment the link is up to the first heartbeat is
// the preflight plus one write, and the preflight only has the connect timeout.
const DEFAULT_HEARTBEAT_MS = 5000;
const HEARTBEAT_BUDGET_MS = 9000;
// What a heartbeat writes: byte 0 is a placeholder, encodeWithKey puts the key there.
const HEARTBEAT_FRAME = [0x00, 0x7f, 0x80];

const newStats = () => ({
  connects: 0, gattOps: 0, gattErrors: 0, timeouts: 0, closeFailures: 0, lateConnects: 0,
  // Heartbeats that were written, and the longest gap in ms between the starts of
  // two writes within one session, counted from the moment the link came up.
  // Heartbeats are not GATT operations: gattOps stays apart.
  heartbeats: 0, hbMaxGapMs: 0,
});
const notImplemented = (step) => new BleError('BLE_UNKNOWN', step, 'not implemented yet');
// Homey may spell a property 'writeWithoutResponse' or in another case or style.
const propName = (p) => String(p).toLowerCase().replace(/[^a-z]/g, '');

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

class BleClient {
  #ble;
  #uuid;
  #peripheral = null;
  #key = null;
  // The heartbeat of the live session, or null: { session, timer, lastStartAt, waiting }.
  // Private, like the key: a timer handle does not belong in inspect or JSON.
  #hb = null;

  /**
   * @param {object} opts
   * @param {object} opts.ble  homey.ble (a FakeManagerBLE in tests)
   * @param {string} opts.peripheralUuid  the uuid of the dongle's peripheral
   * @param {object} [opts.profile]  result of profileLib.getProfile()
   * @param {(line: string) => void} [opts.logger]  receives one redacted line
   * @param {{connect?: number, gatt?: number, close?: number, heartbeat?: number}} [opts.timeouts]  in ms; heartbeat is the timeout of one heartbeat write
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
    const { setTimeout: setT = setTimeout, clearTimeout: clearT = clearTimeout } = opts;
    this._setTimer = (fn, ms) => setT(fn, ms);
    this._clearTimer = (handle) => clearT(handle);
    // The waiting jobs, in the order they will run, and whether one runs now.
    this._jobs = [];
    this._busy = false;
    this._attempt = null;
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
   * all of it. A heartbeat that cannot be written is a failure of connect(),
   * with the code of the cause (BLE_WRITE_NOT_PERMITTED, BLE_NOT_PAIRED,
   * BLE_TIMEOUT, ...). On success the heartbeat runs until the session ends.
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
      const attempt = { abandoned: false, gen };
      this._attempt = attempt;
      try {
        return await this._withTimeout(() => this._connectOnce(attempt), timeoutMs, 'connect');
      } catch (err) {
        throw await this._fail(err, 'connect');
      } finally {
        this._attempt = null;
      }
    });
  }

  async _connectOnce(attempt) {
    this._assertLive(attempt);
    const started = Date.now();
    let adv;
    try {
      adv = await this.#ble.find(this.#uuid);
    } catch (err) {
      throw classifyBleError(err, 'find');
    }
    const { key, articleNumber, model } = parseManufacturerData(adv.manufacturerData);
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
    const hb = this._newHeartbeat(Date.now()); // hbMaxGapMs counts from the moment the link is up
    await this._preflight(peripheral);
    this._assertLive(attempt);
    // The first heartbeat is part of the connect: the dongle gets one before this
    // returns, and a dongle that cannot take it is a failed connect.
    try {
      await this._writeHeartbeat(hb, peripheral, key);
    } catch (err) {
      throw classifyBleError(err, 'heartbeat');
    }
    this._assertLive(attempt);
    this._startHeartbeat(hb); // only now: nothing below can end this attempt any more
    this._log('connected', { step: 'connect', article: articleNumber, model: model && model.profileCode, rssi: adv.rssi, ms: Date.now() - started });
    return { state: 'CONNECTED', model, article: articleNumber };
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
   */
  async _preflight(peripheral) {
    const service = await peripheral.getService(normalizeUuid(SERVICE_UUID));
    const found = await service.discoverCharacteristics(NEEDED.map(([uuid]) => normalizeUuid(uuid)));
    let skipped = 0;
    let missing = 0;
    let writeBlocked = false;
    for (const [uuid, needsWrite] of NEEDED) {
      const char = found.find((c) => normalizeUuid(c.uuid) === normalizeUuid(uuid));
      const props = char && Array.isArray(char.properties) ? char.properties.map(propName) : [];
      if (!char) missing += 1;
      else if (props.length === 0) skipped += 1;
      else if (needsWrite && !props.includes('write') && props.includes('writewithoutresponse')) writeBlocked = true;
    }
    if (skipped > 0) this._log('preflight', { step: 'preflight', state: 'skipped', count: skipped });
    if (missing > 0) {
      this._log('preflight', { step: 'preflight', state: 'missing', count: missing });
      throw new BleError('BLE_MISSING_CHAR', 'preflight', `${missing} needed characteristic(s) not offered`);
    }
    if (writeBlocked) {
      throw new BleError('BLE_WRITE_NOT_PERMITTED', 'preflight', 'The characteristic only offers write without response');
    }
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
    const peripheral = this.#peripheral;
    if (this._attempt) this._attempt.abandoned = true;
    this.#peripheral = null;
    this.#key = null;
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
  async _fail(err, step) {
    const failure = classifyBleError(err, step);
    if (failure.code === 'BLE_TIMEOUT') this._stats.timeouts += 1;
    if (!this.lastCloseReason) this.lastCloseReason = failure;
    const fields = { step: failure.step || step, code: failure.code };
    // The text only when the code says nothing. It is redacted already (BleError does that).
    if (failure.code === 'BLE_UNKNOWN') fields.detail = clipText(failure.message, 160);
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
   */
  _gatt(fn, timeoutMs = this._timeouts.gatt) {
    // At planning time, not when it runs: a longer timeout would break the
    // budget of the heartbeat (see DEFAULT_HEARTBEAT_MS). No silent clamp.
    if (!(timeoutMs <= this._timeouts.gatt)) {
      throw new RangeError(`GATT timeout ${timeoutMs} ms is above the limit of ${this._timeouts.gatt} ms`);
    }
    const session = this._session; // at planning time
    return this._enqueue(async () => {
      if (session !== this._session) throw new BleError('BLE_DISCONNECTED', 'gatt', 'The session this was planned for has ended');
      const peripheral = this.#peripheral;
      this._stats.gattOps += 1;
      try {
        if (!peripheral) throw new BleError('BLE_DISCONNECTED', 'gatt', 'Not connected');
        return await this._withTimeout(() => fn(peripheral), timeoutMs, 'gatt');
      } catch (err) {
        this._stats.gattErrors += 1;
        throw await this._fail(err, 'gatt');
      }
    });
  }

  // The heartbeat state of one session. `lastStartAt` is the start of the last
  // write that succeeded, or the moment the link came up.
  _newHeartbeat(linkUpAt) {
    return {
      session: this._session, timer: null, lastStartAt: linkUpAt, waiting: false,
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
  // read here, inside the job, and never earlier.
  async _heartbeatJob(hb) {
    hb.waiting = false; // it runs now, so the next tick may plan another one
    if (this.#hb !== hb || hb.session !== this._session) {
      throw new BleError('BLE_DISCONNECTED', 'heartbeat', 'The session this was planned for has ended');
    }
    const peripheral = this.#peripheral;
    const key = this.#key;
    try {
      if (!peripheral || key === null) throw new BleError('BLE_DISCONNECTED', 'heartbeat', 'Not connected');
      await this._writeHeartbeat(hb, peripheral, key);
    } catch (err) {
      throw await this._fail(err, 'heartbeat');
    }
  }

  // Write one heartbeat, with the heartbeat timeout, and count it. The gap is
  // measured from START to START: the time stamp is taken before the write.
  async _writeHeartbeat(hb, peripheral, key) {
    const startedAt = Date.now();
    await this._withTimeout(
      () => peripheral.write(normalizeUuid(SERVICE_UUID), normalizeUuid(CHAR.pMode), encodeWithKey(HEARTBEAT_FRAME, key)),
      this._timeouts.heartbeat,
      'heartbeat',
    );
    this._stats.heartbeats += 1;
    this._stats.hbMaxGapMs = Math.max(this._stats.hbMaxGapMs, startedAt - hb.lastStartAt);
    hb.lastStartAt = startedAt;
  }

  /** The raw bytes of one characteristic of the Jura service. */
  _readRaw(charUuid, timeoutMs) {
    return this._gatt((peripheral) => peripheral.read(normalizeUuid(SERVICE_UUID), normalizeUuid(charUuid)), timeoutMs);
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
    return this._gatt(async (peripheral) => {
      const key = this.#key; // here, inside the job, and never earlier
      const raw = await peripheral.read(normalizeUuid(SERVICE_UUID), normalizeUuid(CHAR.status));
      const alarmBytes = decodeKeyed(raw, key);
      // A copy: alarmBytes is a view on the decoded buffer, which has the key on byte 0.
      // Buffer.alloc, not Buffer.from: that one is cut from the shared pool, which
      // also holds the plain heartbeat frame with the key (raw.buffer would show it).
      const copy = Buffer.alloc(alarmBytes.length);
      alarmBytes.copy(copy);
      return decodeAlertBits(copy, this.profile);
    }, timeoutMs);
  }

  // S11 fills these in; until then the transport contract is met.
  async readMaintenancePercent() {
    throw notImplemented('readMaintenancePercent');
  }

  async readTotalBrewCount() {
    throw notImplemented('readTotalBrewCount');
  }

  /**
   * Counters since the previous call, for the device's health line. Numbers
   * only, nothing that belongs to the connection. They start over after the call.
   * @returns {{connects: number, gattOps: number, gattErrors: number, timeouts: number, closeFailures: number, lateConnects: number, heartbeats: number, hbMaxGapMs: number}}
   */
  takeStats() {
    const stats = this._stats;
    this._stats = newStats();
    return stats;
  }
}

module.exports = { BleClient };
