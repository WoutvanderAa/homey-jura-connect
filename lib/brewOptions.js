'use strict';

/**
 * The optional "milk" and "temperature" arguments of the brew cards, as pure
 * functions: no Homey, no timers, no I/O. app.js asks milkTime() and
 * temperatureChoice() what to put in the overrides of a brew. Both are checked
 * against the product that is selected now, and a value that does not fit is
 * refused, never rounded or clipped. An empty field means "what the machine
 * does anyway", so nothing is added. The texts live here so the tests can pin
 * them in one place.
 */

const { translate } = require('./i18n');

const MILK_KINDS = ['milk_amount', 'milk_foam_amount'];

/**
 * An error with the English message and the key and tokens that translate it
 * (lib/i18n.js localizeError reads `err.i18n`).
 * @param {string} message
 * @param {{key: string, tokens: object}} i18n
 * @returns {Error}
 */
function i18nError(message, i18n) {
  const err = new Error(message);
  err.i18n = i18n;
  return err;
}

/**
 * The English label of a pick-list item: the id with its underscores as spaces
 * and every word capitalised ("x_strong" gives "X Strong").
 * @param {string} name item id from the profile
 * @returns {string}
 */
function prettify(name) {
  return name.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * The label of a strength item in the user's language. The named levels have a
 * translation; numbers and any other name (ausgewogen, intensiv) are shown as
 * prettify() makes them.
 * @param {object} homey this.homey (may be undefined or a stand-in without __)
 * @param {string} name item id from the profile
 * @returns {string}
 */
function strengthLabel(homey, name) {
  const english = prettify(name);
  switch (name) {
    case 'mild': return translate(homey, 'option.strength_mild', undefined, english);
    case 'normal': return translate(homey, 'option.strength_normal', undefined, english);
    case 'strong': return translate(homey, 'option.strength_strong', undefined, english);
    case 'x_mild': return translate(homey, 'option.strength_x_mild', undefined, english);
    case 'x_strong': return translate(homey, 'option.strength_x_strong', undefined, english);
    default: return english;
  }
}

/**
 * The label of a temperature item in the user's language.
 * @param {object} homey this.homey (may be undefined or a stand-in without __)
 * @param {string} name item id from the profile (low, normal, high)
 * @returns {string}
 */
function temperatureLabel(homey, name) {
  const english = prettify(name);
  switch (name) {
    case 'low': return translate(homey, 'option.temperature_low', undefined, english);
    case 'normal': return translate(homey, 'option.temperature_normal', undefined, english);
    case 'high': return translate(homey, 'option.temperature_high', undefined, english);
    default: return english;
  }
}

/**
 * The name shown in a sentence for a product, the same rule as lib/brewAmount.js.
 * @param {object} product
 * @returns {string}
 */
function productLabel(product) {
  const raw = typeof product.rawName === 'string' ? product.rawName.trim() : '';
  return raw || product.name;
}

/**
 * Validates the temperature argument of a brew card for the product selected now.
 * @param {object} profile machine profile
 * @param {string} productName product.name in the profile
 * @param {*} value the temperature argument: {id}, a plain id, or empty
 * @param {object} [homey] this.homey, for the label in the user's language that
 *   the sentence for an item this product does not have quotes (the label the
 *   card shows, see temperatureLabel); left out, the English label is quoted
 * @returns {string|null} the item name to send as temperature, or null when
 *   there is nothing to add (not given, unknown product, or a product without
 *   a temperature param, where the value is ignored)
 * @throws {Error} when the id is not an item of this product; `err.i18n` = { key, tokens } translates it
 */
function temperatureChoice(profile, productName, value, homey) {
  const id = value !== null && typeof value === 'object' ? value.id : value;
  if (id === undefined || id === null || id === '') return null;
  const product = profile.products.find((p) => p.name === productName);
  if (!product) return null;
  const param = product.params.find((p) => p.kind === 'temperature');
  if (!param) return null;
  const item = param.items.find((it) => it.name === id);
  if (!item) {
    const shown = productLabel(product);
    const label = temperatureLabel(homey, String(id));
    throw i18nError(
      `Pick the temperature again in this card: "${label}" is not available for ${shown}.`,
      { key: 'card.temperature_unavailable', tokens: { temperature: label, product: shown } }
    );
  }
  return item.name;
}

/**
 * The sentence for a product that makes milk and milk foam as two steps.
 * @param {string} name product name as shown to the person
 * @returns {string}
 */
function milkSeparateText(name) {
  return (
    `${name} on this machine makes milk and milk foam separately, so the milk time cannot be set in a flow yet. ` +
    'Leave Milk empty.'
  );
}

/**
 * The sentence for a milk time outside the range of the milk param.
 * @param {string} name product name as shown to the person
 * @param {number} lo lowest accepted number of seconds
 * @param {number} hi highest accepted number of seconds
 * @returns {string}
 */
function milkRangeText(name, lo, hi) {
  return `The milk time for ${name} must be between ${lo} and ${hi} seconds on this machine.`;
}

/**
 * Validates the milk argument of a brew card for the product selected now.
 * @param {object} profile machine profile
 * @param {string} productName product.name in the profile
 * @param {*} value the milk argument, in seconds
 * @returns {{kind: string, value: number}|null} the param kind to override and
 *   its value, or null when there is nothing to add (not given or 0, unknown
 *   product, or a product without a milk param, where the value is ignored)
 * @throws {Error} with the separate-steps or range sentence; `err.i18n` = { key, tokens } translates it
 */
function milkTime(profile, productName, value) {
  if (value === undefined || value === null || value === '' || value === 0) return null;
  const product = profile.products.find((p) => p.name === productName);
  if (!product) return null;
  const params = MILK_KINDS.map((kind) => product.params.find((p) => p.kind === kind)).filter(Boolean);
  if (params.length === 0) return null;
  const name = productLabel(product);
  let param = params[0];
  if (params.length === 2) {
    // Milk and foam as two steps. One of them with default 0 is not used by
    // this drink, so the other is the one to set; otherwise there is no way
    // to tell which one the person means.
    const used = params.filter((p) => p.default !== 0);
    if (used.length !== 1) throw i18nError(milkSeparateText(name), { key: 'card.milk_separate', tokens: { name } });
    param = used[0];
  }
  const lo = Math.max(param.min == null ? 0 : param.min, 1);
  const hi = param.max == null ? 0xff : param.max;
  if (!Number.isInteger(value) || value < lo || value > hi) throw i18nError(milkRangeText(name, lo, hi), { key: 'card.milk_range', tokens: { name, lo, hi } });
  return { kind: param.kind, value };
}

module.exports = { temperatureChoice, milkTime, milkSeparateText, milkRangeText, prettify, strengthLabel, temperatureLabel };
