'use strict';

/**
 * Error codes for the Bluetooth side, and the translation of what the Homey
 * BLE stack throws into them. The stack only gives text, so the match is on
 * the text, case-insensitive. The literal texts come from the Athom issues:
 * "Not paired" (#460, legacy PIN pairing is not supported) and "Write not
 * permitted" (#459, no write-without-response); both are limits of Homey
 * itself, so trying again does not help (see isNoGo). The texts of the rest
 * are what Homey gives: "Peripheral Not Found: <uuid>" with statusCode 404
 * (#312, BLE_NOT_FOUND), "Could not connect to peripheral" (#454,
 * BLE_CONNECT_FAILED: the dongle was found, the link did not come up; at the find
 * step it stays BLE_NOT_FOUND), "Error running command CONNECT: Timeout after
 * 15000ms". A GATT error 133 does not exist on Homey
 * (that is Android or ESP32), so it stays BLE_UNKNOWN.
 *
 * Nothing here holds bytes or key data: the user message is fixed text, and
 * the message of an error is the original text through redactBle.
 */

const { redactBle } = require('./bleLog');
const { clipText } = require('./frameLog');

const MAX_MESSAGE_CHARS = 300;

// A short English text for the user, per code.
const USER_MESSAGES = {
  BLE_NOT_PAIRED: 'Homey cannot pair with this Bluetooth dongle (Homey limitation)',
  BLE_WRITE_NOT_PERMITTED: 'Homey cannot write to this Bluetooth dongle (Homey limitation: no write without response)',
  BLE_NO_MFR_DATA: 'The dongle sends no machine data in its Bluetooth advertisement, so the machine cannot be recognised',
  BLE_EMPTY_MODEL: 'The machine does not report its model yet, try again in a moment',
  BLE_KEY_MISMATCH: 'A reply from the dongle could not be read (the connection key did not match)',
  BLE_NOT_FOUND: 'The Bluetooth dongle was not found, check that it is powered and within range',
  BLE_CONNECT_FAILED: 'The Bluetooth dongle was found, but Homey could not connect to it',
  BLE_MISSING_CHAR: 'The Bluetooth dongle does not offer the data channels that are needed, is it a Jura Smart Connect?',
  BLE_STATS_NOT_READY: 'The machine did not have its statistics ready yet',
  BLE_STATS_UNSUPPORTED: 'The machine does not support this statistics request',
  BLE_STATS_UNTRACKED: 'The machine does not keep this counter',
  BLE_STATS_KEYED: 'The maintenance data could not be read safely',
  BLE_STATS_INVALID: 'The maintenance data was not plausible',
  BLE_TIMEOUT: 'The Bluetooth dongle did not answer in time',
  BLE_DISCONNECTED: 'The Bluetooth connection to the dongle was lost',
  BLE_UNAVAILABLE: 'Bluetooth is not available on this Homey',
  BLE_UNKNOWN: 'Unexpected Bluetooth error',
};

// Structural: the cause stays, so retrying is pointless. BLE_MISSING_CHAR is
// not on the list on purpose: Homey gives no guarantee that a discovery
// returns every characteristic, so one partial answer must not switch the
// device off for the backoff. A dongle that really lacks them shows up as the
// same code poll after poll, in the health line.
// BLE_NO_MFR_DATA is not on the list either: a paired dongle sent its manufacturer
// data at pairing, so one advertisement without it (or with too little) is a scan
// result that passes, and the next poll usually has it again. The device counts it
// as any other failure. Pairing leaves such a dongle out by its own check in the
// driver, not through this list.
const NO_GO = new Set(['BLE_NOT_PAIRED', 'BLE_WRITE_NOT_PERMITTED']);

// First match wins; the structural ones come first.
const TEXT_RULES = [
  ['BLE_NOT_PAIRED', /not paired/i],
  ['BLE_WRITE_NOT_PERMITTED', /write not permitted/i],
  ['BLE_TIMEOUT', /time(?:d)?[ -]?out/i],
  ['BLE_NOT_FOUND', /peripheral not found/i],
  ['BLE_CONNECT_FAILED', /could not connect to peripheral/i],
  ['BLE_DISCONNECTED', /disconnect|not connected/i],
  ['BLE_UNAVAILABLE', /no (?:\w+ )?adapter|adapter (?:not found|not available|unavailable)|not supported/i],
];

const isKnownCode = (code) => typeof code === 'string' && Object.prototype.hasOwnProperty.call(USER_MESSAGES, code);

class BleError extends Error {
  /**
   * @param {string} code  one of the codes above
   * @param {string} [step]  where it happened, e.g. 'connect'
   * @param {string} [detail]  the original text; it is redacted and cut here
   */
  constructor(code, step, detail) {
    super(clipText(redactBle(detail), MAX_MESSAGE_CHARS) || code);
    this.name = 'BleError';
    this.code = code;
    this.userMessage = isKnownCode(code) ? USER_MESSAGES[code] : USER_MESSAGES.BLE_UNKNOWN;
    this.step = step;
  }
}

/**
 * Turn whatever the Homey BLE stack threw into a BleError. A BleError comes
 * back as it is. A code that is already on the error (BLE_NO_MFR_DATA,
 * BLE_EMPTY_MODEL, BLE_KEY_MISMATCH, ...) stays; otherwise the text decides,
 * then a 404 from find(), and the rest is BLE_UNKNOWN.
 * @param {*} err
 * @param {string} [step]
 * @returns {BleError}
 */
function classifyBleError(err, step) {
  if (err instanceof BleError) return err;
  let text = '';
  if (typeof err === 'string') text = err;
  else if (err && typeof err.message === 'string') text = err.message;
  if (err && isKnownCode(err.code)) return new BleError(err.code, step, text);
  const rule = TEXT_RULES.find(([, pattern]) => pattern.test(text));
  let code = rule ? rule[0] : 'BLE_UNKNOWN';
  // find() rejects with statusCode 404 when the peripheral is not there (#312).
  if (code === 'BLE_UNKNOWN' && step === 'find' && err && err.statusCode === 404) code = 'BLE_NOT_FOUND';
  // A refused find() means the dongle was not found; only after the find is it a failed connect.
  if (code === 'BLE_CONNECT_FAILED' && step === 'find') code = 'BLE_NOT_FOUND';
  return new BleError(code, step, text);
}

/** True when retrying cannot help, because the cause is structural. */
function isNoGo(code) {
  return NO_GO.has(code);
}

module.exports = { BleError, classifyBleError, isNoGo };
