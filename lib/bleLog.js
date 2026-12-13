'use strict';

/**
 * Log lines for the Bluetooth side. Same promise as frameLog.js: a line that
 * is pasted into a public bug report holds no key, no payload and no full
 * MAC address. The manufacturer data of the dongle carries its key, and the
 * key is a secret (see bleAdvertisement.js).
 *
 *  - redactBle(text) makes one piece of text safe to log;
 *  - bleEvent(name, fields) builds one line from an ALLOWLIST of field names.
 *    A field that is not on the list is left out, not redacted: the key, the
 *    manufacturer data and raw payloads can never get in by being passed.
 */

const { redactFrame, clipText } = require('./frameLog');

const REDACTED = '<redacted>';

// The longest a line may be, as in frameLog.js.
const MAX_LINE_CHARS = 300;

// The longest the `detail` field may be. It is cut after the strict redaction, never before.
const MAX_DETAIL_CHARS = 160;

// The known BlueFrog characteristics, on the base 5a40xxxx-ab2e-2548-c435-
// 08c300000710 (Onderzoek Bluetooth in the vault; AlexxIT client.py). The
// ones without a known role are named after their short id.
const UUID_BASE = 'ab2e-?2548-?c435-?08c300000710';
const UUID_NAMES = {
  1523: 'jura-service',
  1524: 'jura-status',
  1525: 'jura-start-product',
  1527: 'jura-char-527',
  1528: 'jura-char-528',
  1529: 'jura-p-mode',
  1530: 'jura-char-530',
  1531: 'jura-about',
  1533: 'jura-stats-533',
  1534: 'jura-stats-534',
  1538: 'jura-char-538',
  1623: 'jura-uart',
};
// Full form (with or without dashes) or just the 8-character short form, and
// never as a piece of a longer run of hex characters.
const UUID_RE = new RegExp(
  `(?<![0-9a-f])5a40(${Object.keys(UUID_NAMES).join('|')})(?:-?${UUID_BASE})?(?![0-9a-f])`,
  'gi',
);

// `<Buffer 2a 28 ...>` as util.inspect shows a Buffer, also when it was cut
// off before the closing `>`.
const BUFFER_RE = /<Buffer\b[^>]*(?:>|$)/gi;

// A Buffer as JSON.stringify gives it, of any length: byte 0 of a frame that
// was written is the key. The quotes may be escaped, when the text was put
// inside a JSON string first.
const BUFFER_JSON_RE = /\{\s*\\?"type\\?"\s*:\s*\\?"Buffer\\?"\s*,\s*\\?"data\\?"\s*:\s*\[[^\]]*\]\s*\}/gi;

// Three or more decimal numbers in brackets, as a list of bytes shows up in an
// error text: `[17,2,3]`, or `Uint8Array(4) [ 1, 2, 3, 4 ]`. Three, not four:
// the heartbeat is a frame of three bytes and its first byte is the key.
const DECIMAL_LIST_RE = /\[\s*\d{1,3}(?:\s*,\s*\d{1,3}){2,}\s*,?\s*\]/g;

// Three or more bytes written as `0x11 0x22 0x33`, joined by spaces or commas.
const HEX_BYTES_RE = /(?<![0-9a-z])0x[0-9a-f]{1,2}(?:[\s,;]+0x[0-9a-f]{1,2}){2,}(?![0-9a-z])/gi;

// Four or more octets joined by the same `:` or `-`. Six is a MAC address;
// any other count is a dump of bytes and is redacted whole.
const OCTETS_RE = /(?<![0-9a-f])[0-9a-f]{2}([:-])[0-9a-f]{2}(?:\1[0-9a-f]{2}){2,}(?![0-9a-f])/gi;

// Every run of 8 or more hex characters. Plain digits count as hex, so a long
// number goes too.
const HEX_RUN_RE = /[0-9a-f]{8,}/gi;

// What bleEvent may print, in this order. The timing fields (findMs, discoveryMs,
// hbWriteMs) and uuidCount are finite numbers; hasName and connectable are
// booleans (FIELD_TYPES below drops any other type). Only durations, counts and flags:
// never the text of a name, a UUID or a byte of an advertisement.
const EVENT_FIELDS = ['step', 'code', 'model', 'article', 'rssi', 'ms', 'ageMs', 'findMs', 'discoveryMs', 'hbWriteMs', 'count', 'state', 'keySame', 'version', 'companyId', 'mode', 'bytes', 'hasName', 'uuidCount', 'connectable', 'detail'];

// The type a value must have to be printed, for the fields that have one.
const FIELD_TYPES = {
  findMs: 'number', discoveryMs: 'number', hbWriteMs: 'number', uuidCount: 'number', hasName: 'boolean', connectable: 'boolean',
};

/**
 * Make one piece of text safe to log. In this order: redactFrame (control
 * characters, handshake frames); known UUIDs become names, before the hex
 * rule would take them; `<Buffer ...>`, a Buffer as JSON, lists of three or
 * more decimal bytes (`[17,2,3]`), `0x11 0x22 0x33` sequences of three or
 * more bytes and other byte dumps go; a MAC address is cut down to its last
 * two octets (`**:**:**:**:ab:cd`); every hex run of 8 or more characters
 * goes. The steps are repeated until nothing changes any more, because one
 * step can make a text that the one before it would have taken (a Buffer
 * display that was not cut off at a word boundary until a hex run next to it
 * was gone). That makes applying it twice give the same result as once.
 * @param {string} text
 * @returns {string}
 */
function redactBle(text) {
  let out = redactPass(text);
  for (let i = 0; i < 4; i++) {
    const next = redactPass(out);
    if (next === out) break;
    out = next;
  }
  return out;
}

function redactPass(text) {
  let out = redactFrame(text);
  out = out.replace(UUID_RE, (m, id) => UUID_NAMES[id]);
  out = out.replace(BUFFER_JSON_RE, REDACTED).replace(BUFFER_RE, REDACTED);
  out = out.replace(DECIMAL_LIST_RE, REDACTED).replace(HEX_BYTES_RE, REDACTED);
  out = out.replace(OCTETS_RE, (m, sep) => {
    const octets = m.split(sep);
    return octets.length === 6 ? `**${sep}**${sep}**${sep}**${sep}${octets[4]}${sep}${octets[5]}` : REDACTED;
  });
  return out.replace(HEX_RUN_RE, REDACTED);
}

// Stricter forms for the `detail` field only (plan X9). `detail` holds the text of an
// error that nothing else could name, so it may be anything; the other fields hold
// numbers and codes, where a number of 6 digits (`total=123456`) must stay readable,
// which is why redactBle itself does not take these.
//  - 3 or more hex pairs, joined by a space, `:`, `-`, `,` or `;`, a comma or a semicolon
//    with or without spaces around it (`a7 7f 80`, `a7:7f:80`, `a7,7f,80`, `a7; 7f; 80`);
//  - 3 or more decimal numbers up to 255, joined by spaces or commas (`167 127 128`);
//  - a hex word of 6 or more characters with at least one digit (`a77f80`; a word of
//    letters only, such as `facade`, is left to the last pass below, which takes a-f only
//    words of 6 or more letters too);
//  - a base64-like run of 8 or more characters that has a digit, a `+` or a `/` in it,
//    or a shorter one that ends in `=` padding. A run of letters only is not taken here:
//    it is a word, and the last pass below keeps or takes it per token.
const DETAIL_HEX_PAIRS_RE = /(?<![0-9a-f])[0-9a-f]{2}(?:(?:[ :-]| *[,;] *)[0-9a-f]{2}){2,}(?![0-9a-f])/gi;
const DETAIL_DECIMALS_RE = /(?<![\d.])(?:25[0-5]|2[0-4]\d|1\d\d|\d{1,2})(?:[ ,]+(?:25[0-5]|2[0-4]\d|1\d\d|\d{1,2})){2,}(?![\d.])/g;
const DETAIL_HEX_WORD_RE = /[0-9a-f]{6,}/gi;
const DETAIL_BASE64_RE = /(?<![A-Za-z0-9+/=])(?:(?=[A-Za-z0-9+/]*[0-9+/])[A-Za-z0-9+/]{8,}={0,2}|[A-Za-z0-9+/]{7,}={1,2})(?![A-Za-z0-9+/=])/g;

// Last pass: an ALLOWLIST per whitespace-separated token. It is an allowlist because every
// deny-pattern for an address or an id (IPv4, dotted MAC, dashed id, IPv6, base64 after
// `word=`) kept leaking in some shape. Punctuation at the start of a token (brackets, quotes,
// `,` `.` `;` `!` `?`, never `:`) and at the end (the same, plus at most one `:`, so
// `Failed:` and `CONNECT:` keep working) stays around the result. The rest of the token
// (the core) is kept only when it is
//  - a plain word: letters, with an optional apostrophe part, or parts joined by `_` or `-`
//    (`BLE_TIMEOUT`, `peripheral's`); letters a-f only and 6 or more of them
//    (`aabbccddeeff`, `deadbeef`) is not a word here;
//  - a namespaced word: letter parts joined by `::` or `.` (`std::error`,
//    `org.bluez.Error.Failed`), unless every part is a-f only (`aabb.ccdd.eeff`);
//  and a word or namespaced word of 2 or more parts must also pass these rules per part (see
//  detailPartsOk), which a lone hex octet or a hex-looking part of an address would break:
//  a part after the first has 3 or more letters, or 1 to 2 letters of which at least one is
//  outside a-f (`by` in `le-connection-abort-by-local` stays; `AA` in `dev_AA_BB_CC` does not),
//  and no part is a-f only with 4 or more letters (`Jura_ddeeff`, `bead-face`). An apostrophe
//  also separates parts for these two rules (`Jura'ddeeff`, `ddeeff's`), while `peripheral's`
//  and `can't` stay, as `s` and `t` have a letter outside a-f;
//  - a plain integer of 1 to 5 digits, with an optional minus (`133`, `-60`);
//  - a number of 1 to 5 digits with a time unit glued on (`15000ms`, `20s`);
//  - a short hex code, `0x` and 1 or 2 hex digits (`0x0e`, `0x85`): one byte, as in the ATT and
//    GATT status texts (a longer one could be part of an address or a key);
//  - exactly one of the public names that redactBle writes for a known UUID (`jura-p-mode`,
//    `jura-stats-533`);
//  - word=number or word:number with such an integer (`status=133`), where the word has
//    3 or more letters (`no_data=1` counts 6) and is not a-f only (`ee:12`, `cafe:443` go),
//    and its parts pass the same per-part rules as a word;
//  - exactly the marker.
// Anything else becomes the marker.
const DETAIL_TOKEN_RE = /^([()[\]{}'"`,.;!?]*)([\s\S]*?)([()[\]{}'"`,.;!?]*:?[()[\]{}'"`,.;!?]*)$/;
const DETAIL_WORD_RE = /^[A-Za-z]+(?:'[A-Za-z]+)?(?:[_-][A-Za-z]+)*$/;
const DETAIL_NAMESPACED_RE = /^[A-Za-z]+(?:(?:::|\.)[A-Za-z]+)+$/;
const DETAIL_INTEGER_RE = /^-?\d{1,5}$/;
const DETAIL_DURATION_RE = /^\d{1,5}(?:ms|s)$/;
const DETAIL_HEX_CODE_RE = /^0x[0-9a-f]{1,2}$/i;
// The public names redactBle itself writes for the known UUIDs. Built from UUID_NAMES.
const DETAIL_KNOWN_NAMES = new Set(Object.keys(UUID_NAMES).map((key) => UUID_NAMES[key]));
const DETAIL_LABELLED_RE = /^((?=(?:[_-]?[A-Za-z]){3})[A-Za-z]+(?:[_-][A-Za-z]+)*)[=:]-?\d{1,5}$/;
const isHexLetters = (part) => /^[a-f]+$/i.test(part);
// The per-part rules for a word of 2 or more parts (see the allowlist comment). A single part
// is judged by its caller only.
function detailPartsOk(parts) {
  const pieces = [];
  parts.forEach((raw) => raw.split("'").forEach((piece) => pieces.push(piece)));
  return pieces.every((part, i) => {
    if (i > 0 && part.length < 3 && isHexLetters(part)) return false;
    return !(pieces.length > 1 && part.length >= 4 && isHexLetters(part));
  });
}
function allowedDetailCore(core) {
  if (core === REDACTED || DETAIL_INTEGER_RE.test(core) || DETAIL_DURATION_RE.test(core) || DETAIL_HEX_CODE_RE.test(core)) return true;
  if (DETAIL_KNOWN_NAMES.has(core)) return true;
  const labelled = DETAIL_LABELLED_RE.exec(core);
  if (labelled) return !isHexLetters(labelled[1].replace(/[_-]/g, '')) && detailPartsOk(labelled[1].split(/[_-]/));
  if (DETAIL_WORD_RE.test(core)) return !/^[a-f]{6,}$/i.test(core.replace(/[_'-]/g, '')) && detailPartsOk(core.split(/[_-]/));
  if (DETAIL_NAMESPACED_RE.test(core)) {
    const parts = core.split(/::|\./);
    return !parts.every(isHexLetters) && detailPartsOk(parts);
  }
  return false;
}
function redactDetailToken(token) {
  const m = DETAIL_TOKEN_RE.exec(token);
  if (!m || m[2] === '') return token;
  return m[1] + (allowedDetailCore(m[2]) ? m[2] : REDACTED) + m[3];
}

/** redactBle, and then the stricter forms above. Applying it twice gives the same text. */
function redactDetail(text) {
  let out = redactBle(text);
  out = out.replace(DETAIL_HEX_PAIRS_RE, REDACTED).replace(DETAIL_DECIMALS_RE, REDACTED);
  out = out.replace(DETAIL_HEX_WORD_RE, (m) => (/[0-9]/.test(m) ? REDACTED : m));
  out = out.replace(DETAIL_BASE64_RE, REDACTED);
  return out.replace(/\S+/g, redactDetailToken);
}

/** Text, numbers and booleans only: an object is never printed. */
function formatValue(value) {
  if (typeof value === 'string') return /^[^\s"=]*$/.test(value) ? value : JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  return null;
}

/**
 * One log line: `name field=value ...`, from the allowlisted fields that are
 * the object's own and hold text, a number or a boolean. Nothing else is
 * read from `fields` and nothing is inspected, so a hidden property such as
 * the `key` of parseManufacturerData() cannot get in. The line goes through
 * redactBle and is cut to 300 characters, in that order as in frameLog.js.
 * @param {string} name
 * @param {object} [fields]
 * @returns {string}
 */
function bleEvent(name, fields) {
  const source = fields !== null && typeof fields === 'object' ? fields : {};
  const parts = [String(name)];
  for (const field of EVENT_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(source, field)) continue;
    // Only `detail` gets the stricter redaction (see redactDetail), and it is cut after that,
    // never before (plan F2): a frame on the cut would be left with 2 bytes that the rule
    // for 3 pairs no longer sees. The callers pass the text whole.
    const raw = source[field];
    // A key is a number and keySame must never be one: only a boolean is printed.
    if (field === 'keySame' && typeof raw !== 'boolean') continue;
    if (Object.prototype.hasOwnProperty.call(FIELD_TYPES, field) && !(typeof raw === FIELD_TYPES[field] && (typeof raw !== 'number' || Number.isFinite(raw)))) continue;
    const value = formatValue(field === 'detail' && typeof raw === 'string' ? clipText(redactDetail(raw), MAX_DETAIL_CHARS) : raw);
    if (value !== null) parts.push(`${field}=${value}`);
  }
  return clipText(redactBle(parts.join(' ')), MAX_LINE_CHARS);
}

// What probeEvent may print, in this order: the measurement report of one session
// (plan S14), meant for a tester. It has an allowlist of its own, apart from
// EVENT_FIELDS. The names follow from the lists below: per characteristic its state
// (`statusProps`: missing or unknown) and one boolean per property it offers
// (`pModeWrite`); per statistics mode (1 and 8) its state, polls, ms, bytes, whether
// the first poll was ready, and the four booleans of the first and of the last poll
// (`m1FirstRawB1isE1`).
const PROBE_CHARS = ['status', 'pMode', 'statsCommand', 'statsData'];
const PROBE_PROPERTIES = ['Read', 'Write', 'WriteWithoutResponse', 'Notify', 'Indicate', 'Other'];
const PROBE_MODES = [1, 8];
const PROBE_POLLS = ['First', 'Last'];
const PROBE_FLAGS = ['RawB0is0E', 'RawB1isE1', 'DecB0is0E', 'DecB1is00'];
const PROBE_FIELDS = ['article', 'profile', 'rssi', 'connectMs', 'hbFirst', 'hbMaxGapMs', 'status'];
for (const name of PROBE_CHARS) {
  PROBE_FIELDS.push(`${name}Props`);
  for (const property of PROBE_PROPERTIES) PROBE_FIELDS.push(`${name}${property}`);
}
for (const mode of PROBE_MODES) {
  for (const part of ['State', 'Polls', 'Ms', 'Bytes', 'FirstReady']) PROBE_FIELDS.push(`m${mode}${part}`);
  // Plan O6: does the maintenance data (mode 8) start with the key byte? Only that mode is asked.
  if (mode === 8) PROBE_FIELDS.push('m8KeyByte');
  for (const poll of PROBE_POLLS) {
    for (const flag of PROBE_FLAGS) PROBE_FIELDS.push(`m${mode}${poll}${flag}`);
  }
}

// A word is a name or a code: letters, digits and underscores, starting with a
// letter or an underscore, at most 24 characters. Digits are allowed after the first
// character, because a profile code (EF1012) has them.
const PROBE_WORD_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,23}$/;

// The probe line is longer than an event line: it holds every field above at most once.
const MAX_PROBE_CHARS = 1500;

/** A boolean, a finite number or a word; anything else is null (left out). */
function probeValue(value) {
  if (typeof value === 'boolean') return String(value);
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : null;
  if (typeof value === 'string') return PROBE_WORD_RE.test(value) ? value : null;
  return null;
}

/**
 * The probe line: `probe field=value ...`, from the PROBE_FIELDS that are the object's
 * own and whose value is a boolean, a finite number or a word (see PROBE_WORD_RE).
 * Any other field, and any other value (text with a space, a long text, bytes, an
 * object, NaN, null), is left out, not redacted: a key or a payload cannot get in by
 * being passed. The line goes through redactBle and is cut to 1500 characters, in that
 * order, as bleEvent does.
 * @param {object} [fields]
 * @returns {string}
 */
function probeEvent(fields) {
  const source = fields !== null && typeof fields === 'object' ? fields : {};
  const parts = ['probe'];
  for (const field of PROBE_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(source, field)) continue;
    const value = probeValue(source[field]);
    if (value !== null) parts.push(`${field}=${value}`);
  }
  return clipText(redactBle(parts.join(' ')), MAX_PROBE_CHARS);
}

module.exports = { redactBle, bleEvent, probeEvent, PROBE_FIELDS };
