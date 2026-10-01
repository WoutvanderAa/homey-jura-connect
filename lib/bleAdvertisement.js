'use strict';

/**
 * Recognise the Jura Smart Connect ("TT214H BlueFrog") from a BLE
 * advertisement and read its manufacturer data.
 *
 * Facts from AlexxIT/Jura (MIT, https://github.com/AlexxIT/Jura), files in
 * custom_components/jura: core/device.py get_machine() (key is byte 0, line
 * 362; article number is bytes 4..5 little-endian, line 329), config_flow.py
 * (name, line 14) and __init__.py (manufacturer id 171, lines 30 and 56).
 * Company id 172 is a dongle with a PIN set (AlexxIT issue #52). Bytes 1 and
 * 2 (BlueFrog version) are not read by AlexxIT; the layout is described in
 * the Jutta-Proto protocol notes (facts only, no code is taken from there).
 * The serial number and production dates are deliberately not parsed.
 *
 * Two shapes of manufacturer data. bleak (AlexxIT) hands over the payload
 * alone. Homey may put the 2-byte company id in front (little-endian: AB 00
 * or AC 00). The two cannot be told apart by content, because a payload
 * whose key is 0xAB or 0xAC and whose byte 1 is 0 looks like the prefix.
 * Heuristic: a real payload was 27 bytes without company id (AlexxIT issue
 * #52 diagnostics), so a buffer of exactly that length is the payload; any
 * other buffer that starts with AB 00 or AC 00 carries the company id. It
 * fails for a dongle with a different payload length whose prefixed buffer
 * is exactly 27 bytes; a measurement on real hardware (plan: O1) settles it.
 */

const { modelForArticle } = require('./models');

const BLUEFROG_NAME = 'TT214H BlueFrog';
// Listed in the AlexxIT issue #52 diagnostics, on the same base as the
// characteristics in client.py. Before connecting, that issue shows only
// 00001523-0000-1000-8000-00805f9b34fb, so the name is the usual match.
const MAIN_SERVICE_UUID = '5a401523-ab2e-2548-c435-08c300000710';

const COMPANY_ID = 0xab;
const COMPANY_ID_PIN = 0xac;
const PAYLOAD_LENGTH = 27;
// Bytes 0..5: key up to and including the article number.
const MIN_PAYLOAD_LENGTH = 6;

function bleError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/** Lower case and no dashes: Homey can hand over UUIDs in several forms. */
function normalizeUuid(u) {
  return typeof u === 'string' ? u.toLowerCase().replace(/-/g, '') : '';
}

/**
 * @param {{localName?: string, serviceUuids?: string[]}} adv
 * @returns {boolean}
 */
function isBlueFrog(adv) {
  if (!adv) return false;
  if (adv.localName === BLUEFROG_NAME) return true;
  const wanted = normalizeUuid(MAIN_SERVICE_UUID);
  return Array.isArray(adv.serviceUuids) && adv.serviceUuids.some((u) => normalizeUuid(u) === wanted);
}

/**
 * Read the manufacturer data, with or without the company id in front.
 * The key is a secret: it is a non-enumerable property `key`, so it is not
 * in Object.keys, JSON.stringify or util.inspect, and no error message
 * holds a byte of the buffer.
 * @param {Buffer|Uint8Array} buf
 * @returns {{articleNumber:number, version:string, companyId:number|null,
 *   pinProtected:boolean|null, model:{label:string, profileCode:string}|null}}
 *   companyId and pinProtected are null when the buffer had no company id.
 * @throws {Error} code BLE_NO_MFR_DATA (missing or too short) or
 *   BLE_EMPTY_MODEL (article number 0, seen right after power-up)
 */
function parseManufacturerData(buf) {
  if (!(buf instanceof Uint8Array)) {
    throw bleError('BLE_NO_MFR_DATA', 'The advertisement has no manufacturer data');
  }
  const prefixed = buf.length !== PAYLOAD_LENGTH && buf[1] === 0x00
    && (buf[0] === COMPANY_ID || buf[0] === COMPANY_ID_PIN);
  const payload = prefixed ? buf.subarray(2) : buf;
  if (payload.length < MIN_PAYLOAD_LENGTH) {
    throw bleError('BLE_NO_MFR_DATA', 'The manufacturer data is too short');
  }
  const articleNumber = payload[4] | (payload[5] << 8);
  if (articleNumber === 0) {
    throw bleError('BLE_EMPTY_MODEL', 'The machine reports no article number yet');
  }
  const companyId = prefixed ? buf[0] : null;
  const result = {
    articleNumber,
    version: `${payload[1]}.${payload[2]}`,
    companyId,
    pinProtected: prefixed ? companyId === COMPANY_ID_PIN : null,
    model: modelForArticle(articleNumber),
  };
  Object.defineProperty(result, 'key', { value: payload[0], enumerable: false });
  return result;
}

module.exports = {
  normalizeUuid,
  isBlueFrog,
  parseManufacturerData,
};
