'use strict';

/**
 * The transport contract: what the device code needs from a connection to a
 * Jura machine, whether it runs over WiFi (JuraClient) or Bluetooth
 * (BleClient). Duck-typed: a transport is any object with these members.
 *
 * @typedef {object} Transport
 * @property {boolean} connected  getter: true while a session is open
 * @property {Error|null} lastCloseReason  the first cause that ended the
 *   connection, null while it has not ended
 * @property {(timeoutMs?: number) => Promise<{state: string}>} connect
 * @property {() => Promise<void>} close
 * @property {(timeoutMs?: number) => Promise<{activeAlerts: any, errors: any, info: any, process: any}>} readStatus
 * @property {(timeoutMs?: number) => Promise<{cleaning: number, filterChange: number, descale: number}>} readMaintenancePercent
 *   a percentage of 0xFF (255) means: not tracked on this machine
 * @property {(timeoutMs?: number) => Promise<number>} readTotalBrewCount
 * @property {() => object} takeStats  numbers and short redacted text only
 *
 * Optional, and only for WiFi: `brew(product, overrides, opts)`. A Bluetooth
 * transport does not have it, so callers must check for it before use.
 */

const METHODS = ['connect', 'close', 'readStatus', 'readMaintenancePercent', 'readTotalBrewCount', 'takeStats'];

/**
 * Check that `obj` honours the contract, without connecting or calling
 * anything. Throws one Error that lists everything that is missing.
 * @param {object} obj
 * @returns {object} obj, so the call can be chained
 */
function assertTransport(obj) {
  const missing = [];
  if (obj === null || (typeof obj !== 'object' && typeof obj !== 'function')) {
    missing.push('(not an object)');
  } else {
    // A getter on the prototype (as in JuraClient) counts: `in`, not hasOwn.
    if (!('connected' in obj)) missing.push('connected');
    if (!('lastCloseReason' in obj)) missing.push('lastCloseReason');
    for (const name of METHODS) {
      if (typeof obj[name] !== 'function') missing.push(`${name}()`);
    }
  }
  if (missing.length > 0) {
    throw new Error(`Not a valid transport, missing: ${missing.join(', ')}`);
  }
  return obj;
}

module.exports = { assertTransport };
