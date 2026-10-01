'use strict';

/**
 * Alert-bit decoder for the status bytes of a Jura machine.
 *
 * Lifted out of lib/juraClient.js (MachineStatus.parse) unchanged, so the
 * WiFi client and the Bluetooth client decode the same bytes the same way.
 * It only knows bytes in, named alerts out: no framing, no prefix, no I/O.
 */

// Status bit -> [name, severity] fallback table (EF536 baseline). Prefer
// the profile-specific ALERTS table (lib/profiles/*.js) when available --
// see decodeAlertBits below.
const FALLBACK_STATUS_BITS = {
  0: ['insert_tray', 'error'],
  1: ['fill_water', 'error'],
  2: ['empty_grounds', 'error'],
  3: ['empty_tray', 'error'],
  10: ['no_beans', 'info'],
  12: ['heating_up', 'info'],
  13: ['coffee_ready', 'info'],
};

/**
 * Turn the status bytes into named alert bits. Bit 0 is the most significant
 * bit of byte 0 (MSB-first); bits beyond the end of `data` count as not set.
 * @param {Buffer} data  the status bytes, without any @TF: prefix
 * @param {{alerts: {bit:number, name:string, severity:string}[]}|null} profile
 */
function decodeAlertBits(data, profile = null) {
  const active = [];
  const errors = [];
  const info = [];
  const process_ = [];

  let bits;
  if (profile && profile.alerts && profile.alerts.length) {
    bits = {};
    for (const a of profile.alerts) bits[a.bit] = [a.name, a.severity];
  } else {
    bits = FALLBACK_STATUS_BITS;
  }

  for (const [bitIndexStr, [name, severity]] of Object.entries(bits)) {
    const bitIndex = Number(bitIndexStr);
    const byteI = Math.floor(bitIndex / 8);
    const bitInByte = bitIndex % 8;
    if (byteI < data.length && ((data[byteI] >> (7 - bitInByte)) & 1)) {
      active.push(name);
      if (severity === 'error') errors.push(name);
      else if (severity === 'process') process_.push(name);
      else info.push(name);
    }
  }
  return {
    raw: data,
    rawHex: data.toString('hex').toUpperCase(),
    activeAlerts: active,
    errors,
    info,
    process: process_,
  };
}

module.exports = {
  FALLBACK_STATUS_BITS,
  decodeAlertBits,
};
