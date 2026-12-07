'use strict';

const { Device } = require('homey');
const models = require('../../lib/models');
const { BleClient } = require('../../lib/bleClient');
const { classifyBleError, isNoGo } = require('../../lib/bleErrors');
const { redactBle, probeEvent } = require('../../lib/bleLog');
const { clipText } = require('../../lib/frameLog');
const { statusCapabilities, maintenanceCapabilities } = require('../../lib/statusCapabilities');

// How often to poll the dongle. Every poll is one Bluetooth session (plan A2:
// connect, read, close), so this is much longer than the 10 s of the WiFi
// device: a connect costs about 5 s on Homey, the GATT discovery after the link
// is up (median 4.85 s in a tester's log); find() itself is a cache hit.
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

// A dongle that reports no machine model cannot be read (BLE_EMPTY_MODEL, thrown before
// it connects). After this many in a row it is treated as a no-go: the text below, and
// the backoff. The count starts over after a poll in which the link came up, which
// means that the advertisement had a model.
const EMPTY_MODEL_LIMIT = 3;
const EMPTY_MODEL_TEXT = 'The dongle reports no machine model, so it cannot be read. Trying again in 15 minutes';

// This many results in a row of the same kind that cannot be used (not ready, a percentage
// out of range) switch that statistics mode off for STATS_RETRY_MS (see _statsAsk). A good
// read starts the count over. BLE_STATS_KEYED is not in the list on purpose (plan F1): a
// first percentage can equal the key byte by chance, so a match may withhold the values of
// that round, but a false positive must never switch the mode off. KEYED does not count,
// and does not break a count of another code either.
const STATS_STREAK_LIMIT = 2;
const STREAK_WORDS = { BLE_STATS_NOT_READY: 'NotReady', BLE_STATS_INVALID: 'Invalid' };
// A mode that a streak switched off is asked again in the first statistics round after
// this time. The structural ones (UNTRACKED, UNSUPPORTED) stay off for the run.
const STATS_RETRY_MS = 30 * 60000;

// A brew total of 0, above this, or below the last one that was accepted is not
// believed (AlexxIT does the same): the stored value stays.
const TOTAL_BREWS_MAX = 1000000;

// The figures of client.takeStats() that add up over polls (see _bankStats).
// The longest heartbeat gap is a maximum, not a sum, and is handled apart.
const HEALTH_SUM_KEYS = ['connects', 'gattOps', 'gattErrors', 'timeouts', 'closeFailures', 'lateConnects', 'heartbeats', 'hbMissed', 'statsPolls', 'statsRuns'];

// The characteristics and the booleans of the probe line (see probeFields), as
// takeProbe() of the client names them. probeEvent in lib/bleLog.js has the
// allowlist of the field names that come from them.
const PROBE_CHARS = ['status', 'pMode', 'statsCommand', 'statsData'];
const PROBE_FLAGS = ['rawB0is0E', 'rawB1isE1', 'decB0is0E', 'decB1is00'];

const CODE_RE = /^[A-Z][A-Z_]{0,31}$/;

/** A code or a name for a log line: letters, digits and underscores only, or 'invalid'. */
function wordOf(text) {
  return typeof text === 'string' && /^[A-Za-z0-9_]{1,24}$/.test(text) ? text : 'invalid';
}

/** The text of an unexpected error, redacted and then cut, for a log line. */
const safeText = (err) => clipText(redactBle(String(err && err.message)), 160);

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
 * @param {{article: number|null, profile: string|null}} identity  the article number and the profile code: of connect(), or of the store when the connect failed
 * @param {object} probe  client.takeProbe()
 * @param {object} stats  client.takeStats() of the same session
 * @param {string} status  'ok', or the code that the status read ended in
 */
function probeFields(identity, probe, stats, status) {
  const fields = {
    article: identity.article,
    profile: identity.profile,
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
    if (rec.mode === 8) fields.m8KeyByte = rec.keyByte;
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
    // the client decode with the fallback alarm bits, until a connect brings a model
    // (see _learnModel).
    this._client = new BleClient({
      ble: this.homey.ble,
      // The uuid of the peripheral. Never in a log line, and not in the probe line either.
      peripheralUuid: this.getData().id,
      profile: this._profileOf(this.getStoreValue('profileCode')),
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
    this._emptyModel = 0; // BLE_EMPTY_MODEL polls in a row, see EMPTY_MODEL_LIMIT
    // True: the next statistics round is skipped (set after a timeout in a statistics step
    // or a close that failed, used up when a round would run, see _succeeded).
    this._skipStatsNext = false;
    // Why a statistics mode is not asked for now, as a word (totalUntracked,
    // totalUnsupported, totalNotReady, maintenanceUnsupported, maintenanceNotReady,
    // maintenanceInvalid), or null. A word of a streak (NotReady, Invalid) lasts
    // STATS_RETRY_MS, Untracked and Unsupported last the run. In memory only: it starts
    // over with the next run of the app. UNSUPPORTED is not final: measurement plan 5
    // decides.
    this._statsOff = { total: null, maintenance: null };
    // The Date.now() at which a streak switched that mode off; null for a mode that is
    // on, or that is off for the run.
    this._statsOffAt = { total: null, maintenance: null };
    // Per mode the code of the last unusable result and how many in a row (STATS_STREAK_LIMIT).
    this._streak = { total: { code: null, count: 0 }, maintenance: { code: null, count: 0 } };
    // The last accepted brew total: the store, as a number (nothing else is stored).
    const stored = this.getStoreValue('lastTotalBrews');
    this._lastTotal = Number.isInteger(stored) && stored > 0 && stored <= TOTAL_BREWS_MAX ? stored : null;
    this._probeLogged = false; // the probe line has been written
    this._probeHadStats = false; // and it held a statistics sequence, so no second one is needed
    // For the health line (_logHealth): polls by outcome and the figures of the
    // client, since the previous line, and when that line was written.
    this._healthPolls = { ok: 0, fail: 0, nogo: 0 };
    this._healthStats = emptyHealthStats();
    this._lastHealthAt = Date.now();
    // Since init, never reset with the health window: seq, cum and upMin on the health
    // line. _healthStandby is of the window (standbyPolls); _lastStatusSig is the last
    // standby and alert set that got a status line.
    this._initAt = this._lastHealthAt;
    this._healthSeq = 0;
    this._cumPolls = { ok: 0, fail: 0, nogo: 0 };
    this._healthStandby = 0;
    this._lastStatusSig = null;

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

  /**
   * The bundled profile of a code from the store, or null for the fallback alarm bits.
   * A code that is not bundled does not make init fail: it is logged (the code only)
   * and the fallback is used.
   */
  _profileOf(code) {
    if (!code) return null;
    try {
      return models.getProfile(code);
    } catch (err) {
      this.error(`Unknown machine profile, using the fallback alarm bits code=${wordOf(code)}`);
      return null;
    }
  }

  /**
   * A device that was paired as "model unknown" has no profile. When a connect brings a
   * model (the article number was there by then), keep the article number and the profile
   * code in the store, and give the client the profile, before the status is read. Never throws.
   */
  async _learnModel(connection) {
    try {
      const client = this._client;
      if (client.profile || !connection.model) return;
      const profile = this._profileOf(connection.model.profileCode);
      if (!profile) return;
      client.profile = profile;
      await this.setStoreValue('articleNumber', connection.article).catch(this.error);
      await this.setStoreValue('profileCode', connection.model.profileCode).catch(this.error);
      this.log(`Model learned article=${connection.article} profile=${wordOf(connection.model.profileCode)}`);
    } catch (err) {
      this.error('Learning the model failed:', safeText(err));
    }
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
      // A bug, not a Bluetooth failure: the text is redacted and then cut before it is logged.
      this.error('Poll crashed:', safeText(err));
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
    let connection = null;
    let status = 'ok'; // what the status read ended in, for the probe line
    let failure = null;
    try {
      connection = await client.connect();
      await this._learnModel(connection);
      const decoded = await client.readStatus();
      await this._succeeded(decoded);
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
   * can fail without failing the poll: the status was fine. Writes one `status` line on
   * the first good poll and on a change of standby or alert names. Never throws.
   */
  async _succeeded(status) {
    try {
      this._okPolls += 1;
      this._pollFailCount = 0;
      this._healthPolls.ok += 1;
      this._cumPolls.ok += 1;
      const { values, warning } = statusCapabilities(status);
      this._noteStatus(!values.onoff, status.activeAlerts);
      await this._setValues(values);
      if (warning !== null) await this.setWarning(warning).catch(this.error);
      else await this.unsetWarning().catch(this.error);
      await this.setAvailable().catch(this.error);
      // The first successful poll, and then every fifth one. A round that is skipped (after a
      // timeout in a statistics step, or a close that failed) uses up the skip.
      if (this._okPolls % STATS_POLL_EVERY === 1) {
        if (this._skipStatsNext) {
          this._skipStatsNext = false;
          this.log('Statistics round skipped');
        } else {
          await this._readStatistics();
        }
      }
    } catch (err) {
      this.error('Handling the status failed:', safeText(err));
    }
  }

  // One `status` line on the first good poll and when standby or the set of active alert
  // names changes (names of our own profile, never bytes). Its own try/catch: a log
  // problem must not fail a good poll.
  _noteStatus(standby, alerts) {
    try {
      if (standby) this._healthStandby += 1;
      const names = Array.isArray(alerts) ? [...new Set(alerts.map(String))].sort() : [];
      const sig = `${standby}|${names.join(',')}`;
      if (sig === this._lastStatusSig) return;
      this._lastStatusSig = sig;
      this.log(clipText(redactBle(`status standby=${standby} alerts=${names.length > 0 ? names.join(',') : 'none'}`), 300));
    } catch (err) {
      this.error('Status line failed:', safeText(err));
    }
  }

  async _setValues(values) {
    for (const capability of Object.keys(values)) {
      await this.setCapabilityValue(capability, values[capability]).catch(this.error);
    }
  }

  /**
   * A poll that failed. A no-go (isNoGo, on the code: not paired, P Mode not writable)
   * makes the device unavailable at once, with the text of the code, and the next poll
   * waits NO_GO_BACKOFF_MS. So does the EMPTY_MODEL_LIMIT-th BLE_EMPTY_MODEL in a row,
   * with a text of its own. Any other failure counts, BLE_NO_MFR_DATA (an advertisement
   * without usable manufacturer data) included: the next poll comes after
   * POLL_INTERVAL_MS, and the device only turns unavailable at POLL_FAIL_THRESHOLD
   * consecutive failures. Returns the time to the next poll. The user message is fixed
   * text per code.
   */
  async _failed(failure) {
    const code = codeOf(failure);
    if (failure.code === 'BLE_EMPTY_MODEL') this._emptyModel += 1;
    if (isNoGo(failure.code)) return this._noGo(code, failure.userMessage);
    if (failure.code === 'BLE_EMPTY_MODEL' && this._emptyModel >= EMPTY_MODEL_LIMIT) {
      return this._noGo(code, EMPTY_MODEL_TEXT);
    }
    this._healthPolls.fail += 1;
    this._cumPolls.fail += 1;
    this._pollFailCount += 1;
    this.error(`Poll failed (count ${this._pollFailCount}, threshold ${POLL_FAIL_THRESHOLD}) code=${code}`);
    if (this._pollFailCount >= POLL_FAIL_THRESHOLD) {
      await this.setUnavailable(failure.userMessage).catch(this.error);
    }
    return POLL_INTERVAL_MS;
  }

  async _noGo(code, text) {
    this._healthPolls.nogo += 1;
    this._cumPolls.nogo += 1;
    this.error(`Poll failed code=${code}: no new try for ${NO_GO_BACKOFF_MS / 60000} minutes`);
    await this.setUnavailable(text).catch(this.error);
    return NO_GO_BACKOFF_MS;
  }

  // ---------- statistics ----------

  /**
   * The statistics of this session, one after the other, never in parallel (they
   * share one command characteristic, and the status was fine before this): first
   * the brew total (mode 1, proven), then the maintenance percentages (mode 8, an
   * assumption, plan O6). A step that fails does not fail the poll. When it has ended
   * the session (NOT_READY and TIMEOUT do), the rest of the round is left out: there is
   * no link to ask on. A mode that is off (see _statsFailed) is not asked for, until
   * _statsAsk says that its time is up. Never throws.
   */
  async _readStatistics() {
    const client = this._client;
    try {
      if (this._statsAsk('total')) {
        try {
          await this._acceptTotal(await client.readTotalBrewCount());
          this._statsGood('total');
        } catch (err) {
          this._statsFailed(err, 'total');
        }
      }
      if (!client.connected) return;
      if (this._statsAsk('maintenance')) {
        try {
          await this._setValues(maintenanceCapabilities(await client.readMaintenancePercent()));
          this._statsGood('maintenance');
        } catch (err) {
          this._statsFailed(err, 'maintenance');
        }
      }
    } catch (err) {
      this.error('Statistics failed:', safeText(err));
    }
  }

  /**
   * Whether this round asks a mode. A mode that a streak switched off is on again from
   * the first round after STATS_RETRY_MS, and its streak starts over (as after a good
   * read), so it takes STATS_STREAK_LIMIT results of the same kind in a row again to
   * switch it off for another STATS_RETRY_MS. A mode without a time is off for the run.
   * It is only called where the round would ask, so a round that is skipped, or that
   * ends before the mode, leaves the word as it is.
   */
  _statsAsk(which) {
    if (this._statsOff[which] === null) return true;
    const at = this._statsOffAt[which];
    if (at === null || Date.now() - at < STATS_RETRY_MS) return false;
    this._statsOff[which] = null;
    this._statsOffAt[which] = null;
    this._statsGood(which);
    return true;
  }

  /** A good read of a mode starts its count of unusable results over. */
  _statsGood(which) {
    this._streak[which] = { code: null, count: 0 };
  }

  /**
   * What a failed statistics step means, on the code of the error:
   *  - BLE_STATS_NOT_READY and BLE_STATS_INVALID (a percentage out of range): the mode is
   *    off for STATS_RETRY_MS after STATS_STREAK_LIMIT of the same kind in a row, and not
   *    before. At the retry the count starts over (see _statsAsk), so it takes
   *    STATS_STREAK_LIMIT of the same kind in a row again. Another kind restarts the
   *    count, a good read clears it (see _statsGood), and any other code leaves it
   *    alone. Before that the next statistics round asks again;
   *  - BLE_STATS_KEYED (the maintenance data starts with the key byte): only this round
   *    has no values. It is not in the count, so it does not switch the mode off and it
   *    does not interrupt a count of another kind (plan F1: it can be a percentage that
   *    equals the key);
   *  - BLE_STATS_UNTRACKED: the machine keeps no brew total, so it is off at once, for
   *    the run;
   *  - BLE_STATS_UNSUPPORTED: that mode is off at once, for the run (not final:
   *    measurement plan 5 decides);
   *  - BLE_TIMEOUT: the next statistics round is skipped;
   *  - anything else (a lost link, a key that does not match): the next poll connects
   *    again.
   * `which` is 'total' or 'maintenance'. The word in _statsOff is `which` and the kind
   * (totalNotReady, maintenanceInvalid, ...), and shows in the health line.
   */
  _statsFailed(err, which) {
    const failure = classifyBleError(err, 'stats');
    const code = failure.code;
    if (code === 'BLE_STATS_UNTRACKED') {
      this._statsOff[which] = `${which}Untracked`;
    } else if (code === 'BLE_STATS_UNSUPPORTED') {
      this._statsOff[which] = `${which}Unsupported`;
    } else if (Object.prototype.hasOwnProperty.call(STREAK_WORDS, code)) {
      const streak = this._streak[which];
      streak.count = streak.code === code ? streak.count + 1 : 1;
      streak.code = code;
      if (streak.count >= STATS_STREAK_LIMIT) {
        this._statsOff[which] = `${which}${STREAK_WORDS[code]}`;
        this._statsOffAt[which] = Date.now();
      }
    } else if (code === 'BLE_TIMEOUT') {
      this._skipStatsNext = true;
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
   * At the end of every poll: take the figures of the client (the poll counts them
   * for its own session, see takeStats), and the probe of the session; a session that
   * failed to close skips the next statistics round; a poll in which the link came up
   * means that the advertisement had a model; the probe line (see _logProbe); and the
   * health line when it is time. Never throws.
   */
  _afterPoll(connection, status) {
    try {
      const client = this._client;
      const stats = client.takeStats();
      const probe = client.takeProbe();
      this._bankStats(stats);
      if (stats.closeFailures > 0) this._skipStatsNext = true;
      if (stats.connects > 0) this._emptyModel = 0;
      this._logProbe(connection, status, probe, stats);
      this._logHealth();
    } catch (err) {
      this.error('Poll bookkeeping failed:', safeText(err));
    }
  }

  /**
   * The probe line is the measurement report of a tester, so it also comes when the connect
   * failed, as long as the link came up and the preflight has the properties (a no-go at the
   * first heartbeat is where O2 and O3 are decided). At most two lines per run: the one after
   * the first such session, and one more after the first session in which a statistics
   * sequence ran, when the first line had none. The article number and the profile code are
   * those of connect(), or of the store when the connect failed. `hbFirst` says whether the
   * first heartbeat was written.
   */
  _logProbe(connection, status, probe, stats) {
    if (!(stats.connects > 0 && probe.preflight)) return;
    const hasStats = probe.stats.length > 0;
    if (!this._probeLogged) {
      this._probeLogged = true;
      this._probeHadStats = hasStats;
    } else if (!this._probeHadStats && hasStats) {
      this._probeHadStats = true;
    } else {
      return;
    }
    const identity = connection
      ? { article: connection.article, profile: connection.model ? connection.model.profileCode : null }
      : { article: this.getStoreValue('articleNumber'), profile: this.getStoreValue('profileCode') };
    this.log(probeEvent(probeFields(identity, probe, stats, status)));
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
   *   closeFailures=N lateConnects=N heartbeats=N hbMissed=N hbMaxGapMs=N statsPolls=N
   *   statsRuns=N close=client|peer|CODE total=N|none statsOff=none|word,word
   *   seq=N cum=ok:N,fail:N,nogo:N upMin=N standbyPolls=N
   *
   * (one line; broken here for width). `seq`, `cum` and `upMin` count since device
   * init and are never reset with the window; `standbyPolls` counts the window.
   * Everything else counts the time since the previous health line, except `close` (why
   * the last session ended: `client` when the client closed it itself, which is what
   * every good poll does, `peer` when the dongle dropped the link, otherwise the code of
   * the failure), `total` (the last brew total that was accepted) and `statsOff` (the
   * modes that are not asked for now, with the reason: for the run, or until the retry,
   * see _statsOff and _statsAsk). The figures are the sums of takeStats() of the polls,
   * and the longest heartbeat gap is the largest of them. Only numbers, codes and fixed
   * words. Never throws: a problem with this line must not break polling.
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
      const standbyPolls = this._healthStandby;
      this._healthStandby = 0;
      this._healthSeq += 1;
      const cum = this._cumPolls;
      const reason = this._client.lastCloseReason;
      let close = 'none';
      if (reason) close = reason.step === 'close' ? 'client' : reason.step === 'disconnect' ? 'peer' : codeOf(reason);
      const off = [this._statsOff.total, this._statsOff.maintenance].filter((word) => word !== null);
      this.log(redactBle(
        `health polls=ok:${polls.ok},fail:${polls.fail},nogo:${polls.nogo} connects=${stats.connects} ` +
          `gattOps=${stats.gattOps} gattErrors=${stats.gattErrors} timeouts=${stats.timeouts} ` +
          `closeFailures=${stats.closeFailures} lateConnects=${stats.lateConnects} heartbeats=${stats.heartbeats} ` +
          `hbMissed=${stats.hbMissed} hbMaxGapMs=${stats.hbMaxGapMs} statsPolls=${stats.statsPolls} statsRuns=${stats.statsRuns} ` +
          `close=${close} total=${this._lastTotal === null ? 'none' : this._lastTotal} ` +
          `statsOff=${off.length > 0 ? off.join(',') : 'none'} ` +
          `seq=${this._healthSeq} cum=ok:${cum.ok},fail:${cum.fail},nogo:${cum.nogo} upMin=${Math.floor((now - this._initAt) / 60000)} standbyPolls=${standbyPolls}`
      ));
    } catch (err) {
      this.error('Health line failed:', safeText(err));
    }
  }

}

module.exports = JuraMachineBleDevice;
