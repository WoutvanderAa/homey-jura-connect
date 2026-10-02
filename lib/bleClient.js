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
 *  - ONE queue for every GATT operation, each with its own timeout.
 *  - Every error goes through classifyBleError and the connection is closed
 *    before it is thrown, so no half-open connection stays behind.
 *  - A close() cancels every connect() that was called before it, also one
 *    that still waits in the queue (the generation counter _gen).
 *  - The key from the advertisement lives only in the private field #key: not
 *    in a return value, an error, a log line, JSON or util.inspect. Log lines
 *    come from bleEvent, which has an allowlist of fields.
 */

const { BleError, classifyBleError } = require('./bleErrors');
const { bleEvent } = require('./bleLog');
const { clipText } = require('./frameLog');
const { normalizeUuid, parseManufacturerData } = require('./bleAdvertisement');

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

// Placeholders until they are measured (plan O7).
const DEFAULT_TIMEOUTS = { connect: 15000, gatt: 8000, close: 3000 };

const newStats = () => ({
  connects: 0, gattOps: 0, gattErrors: 0, timeouts: 0, closeFailures: 0, lateConnects: 0,
});
const notImplemented = (step) => new BleError('BLE_UNKNOWN', step, 'not implemented yet');
// Homey may spell a property 'writeWithoutResponse' or in another case or style.
const propName = (p) => String(p).toLowerCase().replace(/[^a-z]/g, '');

class BleClient {
  #ble;
  #uuid;
  #peripheral = null;
  #key = null;

  /**
   * @param {object} opts
   * @param {object} opts.ble  homey.ble (a FakeManagerBLE in tests)
   * @param {string} opts.peripheralUuid  the uuid of the dongle's peripheral
   * @param {object} [opts.profile]  result of profileLib.getProfile()
   * @param {(line: string) => void} [opts.logger]  receives one redacted line
   * @param {{connect?: number, gatt?: number, close?: number}} [opts.timeouts]  in ms
   * @param {Function} [opts.setTimeout]  default: the global; a device can pass homey.setTimeout
   * @param {Function} [opts.clearTimeout]  default: the global
   */
  constructor(opts = {}) {
    this.#ble = opts.ble;
    this.#uuid = opts.peripheralUuid;
    this.profile = opts.profile || null;
    this._logger = typeof opts.logger === 'function' ? opts.logger : null;
    this._timeouts = Object.assign({}, DEFAULT_TIMEOUTS, opts.timeouts);
    const { setTimeout: setT = setTimeout, clearTimeout: clearT = clearTimeout } = opts;
    this._setTimer = (fn, ms) => setT(fn, ms);
    this._clearTimer = (handle) => clearT(handle);
    this._queue = Promise.resolve();
    this._attempt = null;
    this._gen = 0;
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
   * and run the preflight. `timeoutMs` covers all of it.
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
    await this._preflight(peripheral);
    this._assertLive(attempt);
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
    return this._closeSession();
  }

  // The same, without cancelling a connect() that waits: for the failure paths,
  // the disconnect event and the start of a connect. The timer of a running
  // operation is not touched here: it clears itself when that operation ends,
  // so a hung operation still gets its timeout.
  async _closeSession() {
    const peripheral = this.#peripheral;
    if (this._attempt) this._attempt.abandoned = true;
    this.#peripheral = null;
    this.#key = null;
    if (!peripheral) return;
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

  /** Run `fn` after everything queued before it has ended, like JuraClient._enqueue. */
  _enqueue(fn) {
    const run = this._queue.then(fn);
    this._queue = run.then(() => undefined, () => undefined);
    return run;
  }

  /**
   * One GATT operation, through the queue, with its own timeout. `fn` gets
   * the peripheral. Any failure closes the session before it is thrown.
   */
  _gatt(fn, timeoutMs = this._timeouts.gatt) {
    return this._enqueue(async () => {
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

  // S10 and S11 fill these in; until then the transport contract is met.
  async readStatus() {
    throw notImplemented('readStatus');
  }

  async readMaintenancePercent() {
    throw notImplemented('readMaintenancePercent');
  }

  async readTotalBrewCount() {
    throw notImplemented('readTotalBrewCount');
  }

  /**
   * Counters since the previous call, for the device's health line. Numbers
   * only, nothing that belongs to the connection. They start over after the call.
   * @returns {{connects: number, gattOps: number, gattErrors: number, timeouts: number, closeFailures: number, lateConnects: number}}
   */
  takeStats() {
    const stats = this._stats;
    this._stats = newStats();
    return stats;
  }
}

module.exports = { BleClient };
