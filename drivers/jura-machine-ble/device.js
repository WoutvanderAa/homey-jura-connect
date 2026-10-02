'use strict';

const { Device } = require('homey');
const models = require('../../lib/models');
const { BleClient } = require('../../lib/bleClient');
const { classifyBleError, isNoGo } = require('../../lib/bleErrors');
const { redactBle, probeEvent } = require('../../lib/bleLog');
const { statusCapabilities, maintenanceCapabilities } = require('../../lib/statusCapabilities');

// How often to poll the dongle. Every poll is one Bluetooth session (plan A2:
// connect, read, close), so this is much longer than the 10 s of the WiFi
// device: a connect costs at least 5 s on Homey (find() scans when the
// peripheral is not in its cache).
const POLL_INTERVAL_MS = 60000;

// The first poll comes this long after init, not at once.
const FIRST_POLL_DELAY_MS = 2000;

// After a no-go (see isNoGo in lib/bleErrors.js) trying again cannot help, so
// the next poll comes much later. The device is unavailable meanwhile.
const NO_GO_BACKOFF_MS = 15 * 60000;

// As in the WiFi device: only flip to unavailable after this many *consecutive*
// failed polls, so one hiccup does not flicker the device tile.
const POLL_FAIL_THRESHOLD = 3;

// The statistics (maintenance percentages and the brew total) change slowly and
// cost a lot of time on the link: read them in the first successful poll and then
// in every fifth successful one.
const STATS_POLL_EVERY = 5;

// How often _poll() writes the one-line health summary to the log. There is no
// timer for it: the end of every poll checks whether this long has passed since
// the previous line (see _logHealth).
const HEALTH_EVERY_MS = 300000;

// A brew total of 0, above this, or below the last one that was accepted is not
// believed (AlexxIT does the same): the stored value stays.
const TOTAL_BREWS_MAX = 1000000;

// The figures of client.takeStats() that add up over polls (see _bankStats).
// The longest heartbeat gap is a maximum, not a sum, and is handled apart.
const HEALTH_SUM_KEYS = ['connects', 'gattOps', 'gattErrors', 'timeouts', 'closeFailures', 'lateConnects', 'heartbeats', 'statsPolls', 'statsRuns'];

// The characteristics and the booleans of the probe line (see _probeFields), as
// takeProbe() of the client names them. probeEvent in lib/bleLog.js has the
// allowlist of the field names that come from them.
const PROBE_CHARS = ['status', 'pMode', 'statsCommand', 'statsData'];
const PROBE_FLAGS = ['rawB0is0E', 'rawB1isE1', 'decB0is0E', 'decB1is00'];

const CODE_RE = /^[A-Z][A-Z_]{0,31}$/;

/** The code of an error, for a log line: only a code, and BLE_UNKNOWN when it looks like anything else. */
function codeOf(failure) {
  return failure && typeof failure.code === 'string' && CODE_RE.test(failure.code) ? failure.code : 'BLE_UNKNOWN';
}

/** The figures of the polls since the previous health line: all zero. */
function emptyHealthStats() {
  const stats = { hbMaxGapMs: 0 };
  for (const key of HEALTH_SUM_KEYS) stats[key] = 0;
  return stats;
}

const upFirst = (text) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * The fields of the probe line, flat, for probeEvent. Only numbers, booleans
 * and fixed words: nothing of the connection (no uuid, no address, no key, no
 * bytes). A value that is null (not measured) is left out by probeEvent.
 * @param {{article: number, model: {profileCode: string}|null}} connection  the result of connect()
 * @param {object} probe  client.takeProbe()
 * @param {object} stats  client.takeStats() of the same session
 * @param {string} status  'ok', or the code that the status read ended in
 */
function probeFields(connection, probe, stats, status) {
  const fields = {
    article: connection.article,
    profile: connection.model ? connection.model.profileCode : null,
    rssi: probe.rssi,
    connectMs: probe.connectMs,
    hbFirst: stats.heartbeats > 0,
    hbMaxGapMs: stats.hbMaxGapMs,
    status,
  };
  for (const name of PROBE_CHARS) {
    const value = probe.properties[name];
    if (Array.isArray(value)) {
      for (const word of value) fields[`${name}${upFirst(word)}`] = true;
    } else {
      fields[`${name}Props`] = value;
    }
  }
  for (const rec of probe.stats) {
    const prefix = `m${rec.mode}`;
    fields[`${prefix}State`] = rec.state;
    fields[`${prefix}Polls`] = rec.polls;
    fields[`${prefix}Ms`] = rec.ms;
    fields[`${prefix}Bytes`] = rec.bytes;
    fields[`${prefix}FirstReady`] = rec.firstPollReady;
    for (const [poll, flags] of [['First', rec.first], ['Last', rec.last]]) {
      if (!flags) continue;
      for (const flag of PROBE_FLAGS) fields[`${prefix}${poll}${upFirst(flag)}`] = flags[flag];
    }
  }
  return fields;
}

class JuraMachineBleDevice extends Device {

  async onInit() {
    this.log('Jura machine BLE device init:', this.getName());

    // The profile comes from the store (set at pairing from the article number
    // of the dongle). A dongle that reported no model yet has none: null makes
    // the client decode with the fallback alarm bits.
    const profileCode = this.getStoreValue('profileCode');
    this._client = new BleClient({
      ble: this.homey.ble,
      // The uuid of the peripheral. Never in a log line, and not in the probe line either.
      peripheralUuid: this.getData().id,
      profile: profileCode ? models.getProfile(profileCode) : null,
      // Synchronous on purpose, and the lines are redacted already (bleEvent).
      logger: (line) => this.log(line),
      setTimeout: (fn, ms) => this.homey.setTimeout(fn, ms),
      clearTimeout: (handle) => this.homey.clearTimeout(handle),
    });

    // Always (re-)applied, as in the WiFi device, so the Bluetooth device gets
    // the same titles and icons.
    this.setCapabilityOptions('alarm_generic', {
      title: { en: 'Needs attention', nl: 'Heeft aandacht nodig' },
      icon: '/drivers/jura-machine/assets/alarm_generic.svg',
    }).catch(this.error);
    this.setCapabilityOptions('alarm_beans', {
      icon: '/drivers/jura-machine/assets/alarm_beans.svg',
    }).catch(this.error);
    // alarm_tray = tray/grounds present but full (empty_tray/empty_grounds).
    // alarm_tray_missing = tray not inserted at all (insert_tray).
    this.setCapabilityOptions('alarm_tray', {
      icon: '/drivers/jura-machine/assets/alarm_tray.svg',
    }).catch(this.error);
    this.setCapabilityOptions('alarm_tray_missing', {
      icon: '/drivers/jura-machine/assets/alarm_tray_missing.svg',
    }).catch(this.error);
    this.setCapabilityOptions('alarm_outlet_missing', {
      icon: '/drivers/jura-machine/assets/alarm_outlet_missing.svg',
    }).catch(this.error);
    this.setCapabilityOptions('alarm_rear_cover_missing', {
      icon: '/drivers/jura-machine/assets/alarm_rear_cover_missing.svg',
    }).catch(this.error);

    this._stopped = false; // once set, nothing is planned any more (see _stop)
    this._pollTimer = null;
    this._running = null; // the poll that runs now, if any
    this._okPolls = 0; // successful polls: the rhythm of the statistics
    this._pollFailCount = 0;
    // True: the next session reads no statistics (set after a timeout in a statistics step or a close that failed, see _pollOnce).
    this._skipStatsNext = false;
    // What the machine told us it does not do. In memory only: it starts over with
    // the next run of the app. UNSUPPORTED is not final: measurement plan 5 decides.
    this._totalUntracked = false;
    this._unsupported = { total: false, maintenance: false };
    // The last accepted brew total: the store, as a number (nothing else is stored).
    const stored = this.getStoreValue('lastTotalBrews');
    this._lastTotal = Number.isInteger(stored) && stored > 0 && stored <= TOTAL_BREWS_MAX ? stored : null;
    this._probeLogged = false;
    // For the health line (_logHealth): polls by outcome and the figures of the
    // client, since the previous line, and when that line was written.
    this._healthPolls = { ok: 0, fail: 0, nogo: 0 };
    this._healthStats = emptyHealthStats();
    this._lastHealthAt = Date.now();

    // Read-only, in both directions. `setable: false` in the manifest is not
    // confirmed in the Homey docs, so the listener refuses as well, which is
    // documented behaviour.
    this.registerCapabilityListener('onoff', async () => {
      throw new Error('Read-only over Bluetooth: this prototype cannot switch the machine on or off');
    });

    this._schedule(FIRST_POLL_DELAY_MS);
  }

  async onAdded() {
    this.log('Jura machine BLE device added:', this.getName());
  }

  async onDeleted() {
    await this._stop();
  }

  async onUninit() {
    await this._stop();
  }

  // ---------- polling ----------

  /**
   * Stop for good: nothing is planned after this, the poll that runs is ended
   * and the link is closed. Safe to call twice (onUninit and onDeleted can both
   * come). The client closes first: that cancels a connect that is running and
   * wakes the waits of a statistics sequence, so the poll that runs ends soon.
   */
  async _stop() {
    this._stopped = true;
    this._clearPollTimer();
    try {
      if (this._client) await this._client.close();
    } catch (err) {
      this.error('Closing the Bluetooth link failed');
    }
    if (this._running) await this._running;
  }

  _clearPollTimer() {
    if (this._pollTimer !== null && this._pollTimer !== undefined) {
      this.homey.clearTimeout(this._pollTimer);
      this._pollTimer = null;
    }
  }

  /**
   * Plan the next poll. There is no setInterval: the next poll is planned when
   * the one before it has ended, so two polls never run at once, and a slow one
   * does not pile up the next. At most one timer is open at a time.
   */
  _schedule(ms) {
    if (this._stopped) return;
    this._clearPollTimer();
    this._pollTimer = this.homey.setTimeout(() => {
      this._pollTimer = null;
      this._running = this._poll().catch(() => {}); // _poll never throws; this is only a net
    }, ms);
  }

  /** One poll, and the plan for the next one. Never throws: a poll must not reach Homey. */
  async _poll() {
    let delay = POLL_INTERVAL_MS;
    try {
      delay = await this._pollOnce();
    } catch (err) {
      // A bug, not a Bluetooth failure: the text is cut and redacted before it is logged.
      this.error('Poll crashed:', redactBle(String(err && err.message).slice(0, 160)));
    }
    this._schedule(delay);
  }

  /**
   * One session, as plan A2: connect, read the status and (in the first and every
   * fifth successful poll) the statistics, one after the other, and close, always.
   * Returns the time to the next poll.
   */
  async _pollOnce() {
    const client = this._client;
    // The statistics are skipped in this session when the one before it asked for
    // that (a timeout in a statistics step, or a close that failed).
    const skipStats = this._skipStatsNext;
    this._skipStatsNext = false;
    let connection = null;
    let status = 'ok'; // what the status read ended in, for the probe line
    let failure = null;
    try {
      connection = await client.connect();
      const decoded = await client.readStatus();
      await this._succeeded(decoded, skipStats);
    } catch (err) {
      failure = classifyBleError(err, 'poll');
      status = codeOf(failure);
    } finally {
      try {
        await client.close();
      } catch (err) {
        this.error('Closing the Bluetooth link failed');
      }
    }
    if (this._stopped) return POLL_INTERVAL_MS; // the device is gone: nothing to report or to set
    const delay = failure ? await this._failed(failure) : POLL_INTERVAL_MS;
    this._afterPoll(connection, status);
    return delay;
  }

  /**
   * The status was read: set the capabilities and the warning, the device is
   * available, and in a statistics round read the statistics. The statistics
   * can fail without failing the poll: the status was fine. Never throws.
   */
  async _succeeded(status, skipStats) {
    try {
      this._okPolls += 1;
      this._pollFailCount = 0;
      this._healthPolls.ok += 1;
      const { values, warning } = statusCapabilities(status);
      await this._setValues(values);
      if (warning !== null) await this.setWarning(warning).catch(this.error);
      else await this.unsetWarning().catch(this.error);
      await this.setAvailable().catch(this.error);
      // The first successful poll, and then every fifth one.
      if (!skipStats && this._okPolls % STATS_POLL_EVERY === 1) await this._readStatistics();
    } catch (err) {
      this.error('Handling the status failed:', redactBle(String(err && err.message).slice(0, 160)));
    }
  }

  async _setValues(values) {
    for (const capability of Object.keys(values)) {
      await this.setCapabilityValue(capability, values[capability]).catch(this.error);
    }
  }

  /**
   * A poll that failed. A no-go (isNoGo, on the code) makes the device
   * unavailable at once, with the text of the code, and the next poll waits
   * NO_GO_BACKOFF_MS. Any other failure counts, and the device only turns
   * unavailable at POLL_FAIL_THRESHOLD consecutive failures. Returns the time to
   * the next poll. The user message is fixed text per code.
   */
  async _failed(failure) {
    const code = codeOf(failure);
    if (isNoGo(failure.code)) {
      this._healthPolls.nogo += 1;
      this.error(`Poll failed code=${code}: no new try for ${NO_GO_BACKOFF_MS / 60000} minutes`);
      await this.setUnavailable(failure.userMessage).catch(this.error);
      return NO_GO_BACKOFF_MS;
    }
    this._healthPolls.fail += 1;
    this._pollFailCount += 1;
    this.error(`Poll failed (${this._pollFailCount}/${POLL_FAIL_THRESHOLD}) code=${code}`);
    if (this._pollFailCount >= POLL_FAIL_THRESHOLD) {
      await this.setUnavailable(failure.userMessage).catch(this.error);
    }
    return POLL_INTERVAL_MS;
  }

  // ---------- statistics ----------

  /**
   * The statistics of this session, one after the other, never in parallel (they
   * share one command characteristic, and the status was fine before this): first
   * the maintenance percentages, then the brew total. A step that fails does not
   * fail the poll. When it has ended the session (NOT_READY and TIMEOUT do), the
   * rest of the round is left out: there is no link to ask on. Never throws.
   */
  async _readStatistics() {
    const client = this._client;
    try {
      if (!this._unsupported.maintenance) {
        try {
          await this._setValues(maintenanceCapabilities(await client.readMaintenancePercent()));
        } catch (err) {
          this._statsFailed(err, 'maintenance');
        }
      }
      if (!client.connected) return;
      if (!this._totalUntracked && !this._unsupported.total) {
        try {
          await this._acceptTotal(await client.readTotalBrewCount());
        } catch (err) {
          this._statsFailed(err, 'total');
        }
      }
    } catch (err) {
      this.error('Statistics failed:', redactBle(String(err && err.message).slice(0, 160)));
    }
  }

  /**
   * What a failed statistics step means, on the code of the error:
   *  - BLE_STATS_NOT_READY: nothing changes, the next statistics round asks again;
   *  - BLE_STATS_UNTRACKED: the machine keeps no brew total, so it is not asked for
   *    again in this run;
   *  - BLE_STATS_UNSUPPORTED: that mode is not asked for again in this run (not
   *    final: measurement plan 5 decides);
   *  - BLE_TIMEOUT: no statistics in the next session;
   *  - anything else (a lost link, a key that does not match): the next poll connects
   *    again.
   */
  _statsFailed(err, which) {
    const failure = classifyBleError(err, 'stats');
    switch (failure.code) {
      case 'BLE_STATS_UNTRACKED':
        this._totalUntracked = true;
        break;
      case 'BLE_STATS_UNSUPPORTED':
        this._unsupported[which] = true;
        break;
      case 'BLE_TIMEOUT':
        this._skipStatsNext = true;
        break;
      default:
        break;
    }
    this.error(`Statistics (${which}) failed code=${codeOf(failure)}`);
  }

  /**
   * Keep the brew total when it is believable: not 0, not above TOTAL_BREWS_MAX,
   * and not lower than the last one that was accepted. The store holds only that
   * number. There is no capability or setting for it yet; it goes into the health line.
   */
  async _acceptTotal(total) {
    const last = this._lastTotal;
    let reason = null;
    if (total === 0) reason = 'zero';
    else if (total > TOTAL_BREWS_MAX) reason = 'above_max';
    else if (last !== null && total < last) reason = 'below_last';
    if (reason !== null) {
      this.error(`Brew total rejected reason=${reason}`);
      return;
    }
    if (total === last) return;
    this._lastTotal = total;
    await this.setStoreValue('lastTotalBrews', total).catch(this.error);
  }

  // ---------- the lines in the log ----------

  /**
   * At the end of every poll: take the figures of the client (the poll counts
   * them for its own session, see takeStats), and the probe of the session; a
   * session that failed to close asks for no statistics in the next one; the
   * probe line comes once, after the first session in which the connect worked;
   * and the health line when it is time. Never throws.
   */
  _afterPoll(connection, status) {
    try {
      const client = this._client;
      const stats = client.takeStats();
      const probe = client.takeProbe();
      this._bankStats(stats);
      if (stats.closeFailures > 0) this._skipStatsNext = true;
      if (connection !== null && !this._probeLogged) {
        this._probeLogged = true;
        this.log(probeEvent(probeFields(connection, probe, stats, status)));
      }
      this._logHealth();
    } catch (err) {
      this.error('Poll bookkeeping failed:', redactBle(String(err && err.message).slice(0, 160)));
    }
  }

  /** Add the figures of one session to the ones for the health line. */
  _bankStats(stats) {
    const banked = this._healthStats;
    for (const key of HEALTH_SUM_KEYS) banked[key] += stats[key];
    banked.hbMaxGapMs = Math.max(banked.hbMaxGapMs, stats.hbMaxGapMs);
  }

  /**
   * Once per HEALTH_EVERY_MS, write one line that sums up how the link has been
   * doing since the previous one. Called at the end of every poll and does
   * nothing until that much time has passed, so no timer is needed. Fixed shape,
   * so a report can be searched and parsed:
   *
   *   health polls=ok:N,fail:N,nogo:N connects=N gattOps=N gattErrors=N timeouts=N
   *   closeFailures=N lateConnects=N heartbeats=N hbMaxGapMs=N statsPolls=N
   *   statsRuns=N close=CODE total=N|none statsOff=none|word,word
   *
   * (one line; broken here for width). Everything counts the time since the
   * previous health line, except `close` (the code of the reason the last session
   * ended), `total` (the last brew total that was accepted) and `statsOff` (what
   * the machine does not do, in this run: totalUntracked, totalUnsupported,
   * maintenanceUnsupported). The figures are the sums of takeStats() of the polls,
   * and the longest heartbeat gap is the largest of them. Only numbers, codes and
   * fixed words. Never throws: a problem with this line must not break polling.
   */
  _logHealth() {
    try {
      const now = Date.now();
      if (now - this._lastHealthAt < HEALTH_EVERY_MS) return;
      this._lastHealthAt = now;
      const polls = this._healthPolls;
      const stats = this._healthStats;
      this._healthPolls = { ok: 0, fail: 0, nogo: 0 };
      this._healthStats = emptyHealthStats();
      const reason = this._client.lastCloseReason;
      const off = [];
      if (this._totalUntracked) off.push('totalUntracked');
      if (this._unsupported.total) off.push('totalUnsupported');
      if (this._unsupported.maintenance) off.push('maintenanceUnsupported');
      this.log(redactBle(
        `health polls=ok:${polls.ok},fail:${polls.fail},nogo:${polls.nogo} connects=${stats.connects} ` +
          `gattOps=${stats.gattOps} gattErrors=${stats.gattErrors} timeouts=${stats.timeouts} ` +
          `closeFailures=${stats.closeFailures} lateConnects=${stats.lateConnects} heartbeats=${stats.heartbeats} ` +
          `hbMaxGapMs=${stats.hbMaxGapMs} statsPolls=${stats.statsPolls} statsRuns=${stats.statsRuns} ` +
          `close=${reason ? codeOf(reason) : 'none'} total=${this._lastTotal === null ? 'none' : this._lastTotal} ` +
          `statsOff=${off.length > 0 ? off.join(',') : 'none'}`
      ));
    } catch (err) {
      this.error('Health line failed:', redactBle(String(err && err.message).slice(0, 160)));
    }
  }

}

module.exports = JuraMachineBleDevice;
