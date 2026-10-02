'use strict';

const { Driver } = require('homey');
const { isBlueFrog, parseManufacturerData } = require('../../lib/bleAdvertisement');
const { classifyBleError } = require('../../lib/bleErrors');
const { bleEvent } = require('../../lib/bleLog');
const { clipText } = require('../../lib/frameLog');

// ManagerBLE#discover() takes only an optional serviceFilter (apps-sdk-v3
// reference), no timeout: Homey scans for a time of its own. This is a guard
// on how long the pair view waits for it, not a scan duration.
const DISCOVER_TIMEOUT_MS = 15000;

// Shown for a dongle whose model cannot be named: it reports no article
// number yet (Plan O9), or one that is not in lib/models.js (Plan O12).
const UNKNOWN_MODEL_NAME = 'Jura Smart Connect (model unknown)';

// lib/models.js ends the label of a model that nobody has verified yet with
// this suffix, which starts with an em-dash. The name of a device is shown to
// the user and an em-dash does not belong there, so the name is the label
// without the suffix, with nothing in its place. lib/models.js stays as it is,
// because the WiFi pair view uses the same label.
const EXPERIMENTAL_SUFFIX = ' \u2014 experimental, untested';

function plainLabel(label) {
  return label.endsWith(EXPERIMENTAL_SUFFIX) ? label.slice(0, -EXPERIMENTAL_SUFFIX.length) : label;
}

class JuraMachineBleDriver extends Driver {

  async onInit() {
    this.log('Jura machine BLE driver init');
  }

  /**
   * Pairing is discovery only: it never connects. The list holds the Smart
   * Connect dongles in range (recognised by isBlueFrog). A dongle with a PIN
   * is left out, because PIN is out of scope for the prototype, and so is one
   * that sends no usable manufacturer data. A dongle with an empty article
   * number is listed, so a tester can still pair it (Plan O9).
   *
   * A listed device holds the name, the peripheral uuid as its id, and in the
   * store the article number and the profile code. The key, the manufacturer
   * data, the MAC address and the signal strength are never copied from the
   * advertisement.
   */
  async onPairListDevices() {
    const started = Date.now();
    let advertisements;
    try {
      advertisements = await this._discover();
    } catch (err) {
      const failure = classifyBleError(err, 'discover');
      const fields = { step: 'pair', state: 'failed', code: failure.code, ms: Date.now() - started };
      if (failure.code === 'BLE_UNKNOWN') fields.detail = clipText(failure.message, 160);
      this.log(bleEvent('pair', fields));
      throw Object.assign(new Error(failure.userMessage), { code: failure.code });
    }

    const skipped = { other: 0, noData: 0, pin: 0 };
    let emptyModel = 0;
    const devices = [];
    for (const adv of advertisements) {
      if (!isBlueFrog(adv)) {
        skipped.other += 1;
        continue;
      }
      let parsed = null;
      try {
        parsed = parseManufacturerData(adv.manufacturerData);
      } catch (err) {
        // BLE_EMPTY_MODEL is listed without a model. The only other code is
        // BLE_NO_MFR_DATA (missing or too short): nothing to pair with.
        if (!err || err.code !== 'BLE_EMPTY_MODEL') {
          skipped.noData += 1;
          continue;
        }
        emptyModel += 1;
      }
      if (parsed && parsed.pinProtected === true) {
        skipped.pin += 1;
        continue;
      }
      const model = parsed ? parsed.model : null;
      devices.push({
        name: model ? plainLabel(model.label) : UNKNOWN_MODEL_NAME,
        data: { id: adv.uuid },
        store: {
          articleNumber: parsed ? parsed.articleNumber : null,
          profileCode: model ? model.profileCode : null,
        },
      });
    }

    const detail = `seen=${advertisements.length} other=${skipped.other} no_data=${skipped.noData} pin=${skipped.pin} empty_model=${emptyModel}`;
    this.log(bleEvent('pair', { step: 'pair', state: 'ok', count: devices.length, ms: Date.now() - started, detail }));
    return devices;
  }

  // discover() with a time limit. A late answer or a late failure after the
  // limit is dropped, and the timer never outlives the call.
  async _discover() {
    let timer;
    const timeout = new Promise((resolve, reject) => {
      timer = this.homey.setTimeout(() => {
        reject(Object.assign(new Error(`discover timed out after ${DISCOVER_TIMEOUT_MS} ms`), { code: 'BLE_TIMEOUT' }));
      }, DISCOVER_TIMEOUT_MS);
    });
    try {
      return await Promise.race([(async () => this.homey.ble.discover())(), timeout]);
    } finally {
      this.homey.clearTimeout(timer);
    }
  }

}

module.exports = JuraMachineBleDriver;
