'use strict';

/**
 * Jura BLE (Smart Connect) obfuscation cipher.
 *
 * Source: JavaScript port of `custom_components/jura/core/encryption.py`
 * (the tables and shuffle) and of `encrypt()` in
 * `custom_components/jura/core/client.py` from AlexxIT/Jura
 * (https://github.com/AlexxIT/Jura).
 * License of that source: MIT, Copyright (c) 2023 AlexxIT. The notice is
 * repeated in LICENSE under "Third-party notices". AlexxIT's files are the
 * only source of this port.
 *
 * On the wire, byte 0 of every plain BLE message is the key byte that the
 * machine advertises. The cipher works per nibble and is self-inverse, so
 * one function encodes and decodes.
 */

// Permutation tables (4-bit), as in AlexxIT's encryption.py (NUMB1, NUMB2).
const NUMB1 = [14, 4, 3, 2, 1, 13, 8, 11, 6, 15, 12, 7, 10, 5, 0, 9];
const NUMB2 = [10, 6, 13, 12, 14, 11, 1, 9, 15, 7, 0, 5, 3, 2, 4, 8];

// Python's `%` never returns a negative number, JS's does (see the note in
// lib/crypto.js). Several terms below subtract, so use a positive modulo.
const mod = (n, m) => ((n % m) + m) % m;

function shuffle(src, cnt, key1, key2) {
  const i1 = mod(cnt >> 4, 256);
  const i2 = NUMB1[mod(src + cnt + key1, 256) % 16];
  const i3 = NUMB2[mod(i2 + key2 + i1 - cnt - key1, 256) % 16];
  const i4 = NUMB1[mod(i3 + key1 + cnt - key2 - i1, 256) % 16];
  return mod(i4 - cnt - key1, 256) % 16;
}

function assertKey(key) {
  // The key is a secret: never put its value in an error message.
  if (!Number.isInteger(key) || key < 0 || key > 255) {
    throw new RangeError('BLE key must be an integer from 0 to 255');
  }
}

function assertBytes(bytes) {
  if (!(bytes instanceof Uint8Array) && !Array.isArray(bytes)) {
    throw new TypeError('BLE cipher input must be a Buffer, Uint8Array or array of bytes');
  }
}

/**
 * Encode or decode `buf` with `key` (symmetric). Returns a new Buffer.
 * @param {Buffer|Uint8Array|number[]} buf
 * @param {number} key 0..255
 * @returns {Buffer}
 */
function encdec(buf, key) {
  assertBytes(buf);
  assertKey(key);
  const key1 = key >> 4;
  const key2 = key & 0x0f;
  const out = Buffer.alloc(buf.length);
  for (let i = 0; i < buf.length; i++) {
    const hi = shuffle((buf[i] >> 4) & 0x0f, 2 * i, key1, key2);
    const lo = shuffle(buf[i] & 0x0f, 2 * i + 1, key1, key2);
    out[i] = (hi << 4) | lo;
  }
  return out;
}

/**
 * Put `key` on byte 0 of a copy of `payload` (the caller's byte 0 is a
 * placeholder, as in AlexxIT's `encrypt()`), then encode it.
 * @param {Buffer|Uint8Array|number[]} payload at least one byte
 * @param {number} key 0..255
 * @returns {Buffer}
 */
function encodeWithKey(payload, key) {
  assertBytes(payload);
  assertKey(key);
  if (payload.length === 0) {
    throw new RangeError('BLE payload needs a first byte to hold the key');
  }
  const data = Buffer.from(payload);
  data[0] = key;
  return encdec(data, key);
}

/**
 * Decode `raw` and check that byte 0 is `key`. Returns the rest, without
 * the key byte. Throws an Error with code BLE_KEY_MISMATCH otherwise.
 * @param {Buffer|Uint8Array|number[]} raw
 * @param {number} key 0..255
 * @returns {Buffer}
 */
function decodeKeyed(raw, key) {
  const plain = encdec(raw, key);
  if (plain.length === 0 || plain[0] !== key) {
    const err = new Error('BLE reply did not decode with the expected key');
    err.code = 'BLE_KEY_MISMATCH';
    throw err;
  }
  return plain.subarray(1);
}

module.exports = {
  encdec,
  encodeWithKey,
  decodeKeyed,
};
