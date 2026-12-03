'use strict';

const { App } = require('homey');
const models = require('./lib/models');
const profileLib = require('./lib/profile');
const brewChoices = require('./lib/brewChoices');
const { cupCount, COUNT_TEXT, SERIES_I18N } = require('./lib/brewSeries');
const { waterAmount } = require('./lib/brewAmount');
const { milkTime, temperatureChoice, strengthLabel, temperatureLabel } = require('./lib/brewOptions');
const { translate, localizeError } = require('./lib/i18n');
const { redactFrame, clipText } = require('./lib/frameLog');

// An error with the key and tokens that translate its English message (see
// localizeError in lib/i18n.js).
const withI18n = (err, i18n) => {
  err.i18n = i18n;
  return err;
};

class JuraConnectApp extends App {

  async onInit() {
    this.log('Jura Connect app is running');

    const brewAction = this.homey.flow.getActionCard('brew_product');

    // A run listener whose errors reach the person in their language: the lib
    // functions and the checks below give an error an `i18n` (key and tokens)
    // next to its English message, and this turns it into the translated one.
    const localized = (run) => async (args) => {
      try {
        return await run(args);
      } catch (err) {
        throw localizeError(this.homey, err);
      }
    };

    const getDeviceProfile = (device) => {
      const store = device.getStore();
      const settings = device.getSettings();
      const profileCode = settings.profile_code || store.profileCode || models.DEFAULT_PROFILE_CODE;
      return models.getProfile(profileCode);
    };

    // The id of the temperature choice in a log line: a clipped id, like the
    // other machine text that reaches a log (see safeText in device.js).
    const logId = (choice) => {
      const id = choice && typeof choice === 'object' ? choice.id : choice;
      return id ? clipText(redactFrame(id), 40) : '-';
    };

    brewAction.registerRunListener(localized(async (args) => {
      // First, before any check: without this line a brew from this card cannot
      // be told apart from a button in a diagnostics report, and a refused card
      // would leave no trace at all. Only ids and numbers, no name or address.
      args.device.log(
        `flow brew_product product=${args.product.id} ml=${Number.isFinite(args.ml) ? args.ml : '-'} ` +
          `strength=${(args.strength && args.strength.id) || '-'} ` +
          `milk=${Number.isFinite(args.milk) ? args.milk : '-'} temperature=${logId(args.temperature)}`
      );
      const overrides = {};
      if (args.strength && args.strength.id === brewChoices.GROUND_COFFEE_ID) {
        // Experimental "Ground coffee": only for the products in the allow-list
        // of lib/brewChoices.js, checked against the product selected now.
        // Anything else is refused, so beans are never brewed while the card
        // says "Ground coffee".
        const profile = getDeviceProfile(args.device);
        if (!brewChoices.groundCoffeeOffered(profile, args.product.id)) {
          const product = profile.products.find((p) => p.name === args.product.id);
          const shown = (product && product.rawName.trim()) || args.product.id;
          throw withI18n(
            new Error(`Pick the strength again in this card: "Ground coffee" is not available for ${shown}.`),
            { key: 'card.ground_coffee_unavailable', tokens: { product: shown } }
          );
        }
        overrides.ground_coffee = true;
      } else if (args.strength && args.strength.id) {
        // The strength argument keeps its value when the user changes the
        // product in the same card, so check it against the product that is
        // selected now (same lookup as the strength autocomplete below). A
        // product without an adjustable strength just ignores it (the
        // argument is optional); one that has it but not this level fails
        // with a sentence, before anything is sent.
        const product = getDeviceProfile(args.device).products.find((p) => p.name === args.product.id);
        const strengthParam = product && product.params.find((p) => p.kind === 'coffee_strength');
        if (strengthParam) {
          if (!strengthParam.items.some((it) => it.name === args.strength.id)) {
            throw withI18n(
              new Error(`Pick the strength again in this card: "${args.strength.id}" is not available for ${product.rawName}.`),
              { key: 'card.strength_unavailable', tokens: { strength: args.strength.id, product: product.rawName } }
            );
          }
          overrides.coffee_strength = args.strength.id;
        }
      }
      const amount = waterAmount(getDeviceProfile(args.device), args.product.id, args.ml);
      if (amount !== null) overrides.water_amount = amount;
      const milk = milkTime(getDeviceProfile(args.device), args.product.id, args.milk);
      if (milk !== null) overrides[milk.kind] = milk.value;
      const temperature = temperatureChoice(getDeviceProfile(args.device), args.product.id, args.temperature, this.homey);
      if (temperature !== null) overrides.temperature = temperature;
      await args.device.brew(args.product.id, overrides);
      return true;
    }));

    // Only products whose recipe builds without any override are offered: a
    // product that cannot be built (EF562's 2 Ristretti, whose default
    // temperature is not one of its items) would fail on every run.
    const buildsWithoutOverrides = (product) => {
      try {
        profileLib.buildRecipeHex(product, {});
        return true;
      } catch {
        return false;
      }
    };

    // The 2x products are named "2 Espressi" or "2 Coffee" on the machine, so a
    // search for "espresso" would miss them: they also match "2x espresso" and
    // "2x coffee". Shared by both product pickers so they stay the same.
    const matchesProductQuery = (profile, product, q) => {
      if (!q || product.rawName.toLowerCase().includes(q) || product.name.includes(q)) return true;
      const doubles = brewChoices.doubleProducts(profile);
      return (
        (doubles.espresso === product && '2x espresso'.includes(q)) ||
        (doubles.coffee === product && '2x coffee'.includes(q))
      );
    };

    // The brewable set differs per profile (EF533 vs EF533V2 vs ...),
    // so the picker is filled from the device's own profile rather
    // than a fixed list -- see lib/profiles/*.js for what each has. The
    // active products, plus the few inactive ones lib/brewChoices.js names.
    brewAction.registerArgumentAutocompleteListener('product', async (query, args) => {
      const profile = getDeviceProfile(args.device);
      const q = query.trim().toLowerCase();
      return brewChoices
        .offeredProducts(profile)
        .filter(buildsWithoutOverrides)
        .filter((p) => matchesProductQuery(profile, p, q))
        .map((p) => ({ id: p.name, name: p.rawName }));
    });

    // Strength options for the (optional) "strength" argument come
    // straight from the selected product's own coffee_strength param --
    // whatever names/range that specific product on that specific
    // device's profile actually has (mild/normal/strong, a 1-10 numeric
    // scale, a named 5-level scale, ...), not a hardcoded per-model
    // table -- see lib/profile.js's encodeParam, which already resolves
    // an item by this exact name. Empty when nothing's been picked yet
    // or the product has no adjustable strength (e.g. hot water); the
    // argument is optional, so an empty list just leaves it unset.
    brewAction.registerArgumentAutocompleteListener('strength', async (query, args) => {
      if (!args.product) return [];
      const profile = getDeviceProfile(args.device);
      const product = profile.products.find((p) => p.name === args.product.id);
      const strengthParam = product && product.params.find((p) => p.kind === 'coffee_strength');
      if (!strengthParam) return [];
      const q = query.trim().toLowerCase();
      // Typing filters on the id or the label in the user's language.
      const choices = strengthParam.items
        .map((it) => ({ id: it.name, name: strengthLabel(this.homey, it.name) }))
        .filter((c) => !q || c.id.toLowerCase().includes(q) || c.name.toLowerCase().includes(q));
      if (brewChoices.groundCoffeeOffered(profile, product.name)) {
        // Experimental, only on the C3 (see lib/brewChoices.js).
        const label = translate(this.homey, 'option.ground_coffee', undefined, 'Ground coffee');
        if (!q || label.toLowerCase().includes(q) || brewChoices.GROUND_COFFEE_ID.includes(q)) {
          choices.push({ id: brewChoices.GROUND_COFFEE_ID, name: label });
        }
      }
      return choices;
    });

    // Temperature options for the (optional) "temperature" argument come from
    // the selected product's own temperature param, like the strength list: a
    // product with only normal and high does not offer low. Empty when nothing
    // has been picked yet or the product has no temperature. Typing filters on
    // the id or the label. One function for both brew cards, so they stay the
    // same.
    const temperatureChoices = async (query, args) => {
      if (!args.product) return [];
      const profile = getDeviceProfile(args.device);
      const product = profile.products.find((p) => p.name === args.product.id);
      const temperatureParam = product && product.params.find((p) => p.kind === 'temperature');
      if (!temperatureParam) return [];
      const q = query.trim().toLowerCase();
      return temperatureParam.items
        .map((it) => ({ id: it.name, name: temperatureLabel(this.homey, it.name) }))
        .filter((c) => !q || c.id.toLowerCase().includes(q) || c.name.toLowerCase().includes(q));
    };
    brewAction.registerArgumentAutocompleteListener('temperature', temperatureChoices);

    // Every custom alarm_*_true/_false trigger fires on its own (Homey
    // auto-triggers <boolean capability>_true/_false when
    // setCapabilityValue changes it) -- only the condition cards need a
    // listener here. alarm_water is a real Homey system capability and
    // already ships with its own trigger/condition cards.
    this.homey.flow
      .getConditionCard('alarm_beans_on')
      .registerRunListener(async (args) => args.device.getCapabilityValue('alarm_beans') === true);

    this.homey.flow
      .getConditionCard('alarm_tray_on')
      .registerRunListener(async (args) => args.device.getCapabilityValue('alarm_tray') === true);

    this.homey.flow
      .getConditionCard('alarm_tray_missing_on')
      .registerRunListener(async (args) => args.device.getCapabilityValue('alarm_tray_missing') === true);

    this.homey.flow
      .getConditionCard('alarm_outlet_missing_on')
      .registerRunListener(async (args) => args.device.getCapabilityValue('alarm_outlet_missing') === true);

    this.homey.flow
      .getConditionCard('alarm_rear_cover_missing_on')
      .registerRunListener(async (args) => args.device.getCapabilityValue('alarm_rear_cover_missing') === true);

    // Maintenance-percent conditions and crossed-above triggers. Unlike
    // the boolean alarm_* capabilities above, Homey doesn't auto-fire
    // anything for a plain "number" capability, so device.js calls
    // .trigger() itself (in _poll()'s maintenance-read block) whenever
    // a reading changes, passing both the new and previous value as
    // state -- the run listener below is what turns that into a
    // one-shot "just crossed this specific flow's threshold" check,
    // since multiple flows can each have their own threshold watching
    // the same underlying value stream.
    const registerMaintenanceCards = (capability, triggerId, conditionId) => {
      this.homey.flow
        .getDeviceTriggerCard(triggerId)
        .registerRunListener(async (args, state) => state.previousValue < args.threshold && state.value >= args.threshold);

      this.homey.flow.getConditionCard(conditionId).registerRunListener(async (args) => {
        const value = args.device.getCapabilityValue(capability);
        // null on profiles that don't track this type (e.g. no filter
        // cartridge fitted) -- can't be "above" a threshold with no
        // reading, so treat that as false rather than coercing null to 0.
        return value != null && value >= args.threshold;
      });
    };

    registerMaintenanceCards(
      'jura_maintenance_cleaning',
      'jura_maintenance_cleaning_crossed_above',
      'jura_maintenance_cleaning_above'
    );
    registerMaintenanceCards(
      'jura_maintenance_filter',
      'jura_maintenance_filter_crossed_above',
      'jura_maintenance_filter_above'
    );
    registerMaintenanceCards(
      'jura_maintenance_descale',
      'jura_maintenance_descale_crossed_above',
      'jura_maintenance_descale_above'
    );

    // Ready state (see _updateReadiness in device.js). The trigger
    // machine_became_ready is fired by the device itself and needs no
    // listener; only the condition is answered here.
    this.homey.flow
      .getConditionCard('machine_is_ready')
      .registerRunListener(async ({ device }) => device.isReadyToBrew());

    // "Brew a product several times" and its stop card. The run listener
    // repeats the strength check of brew_product on purpose, but not the
    // "Ground coffee" choice: that one is refused here. Cup 1 goes out through
    // device.startBrewSeries; the device sends the next cups itself.
    const seriesAction = this.homey.flow.getActionCard('brew_series');

    seriesAction.registerRunListener(localized(async (args) => {
      // A flow token can bypass the min and max of the number field.
      const count = cupCount(args.count);
      if (count === null) throw withI18n(new Error(COUNT_TEXT), SERIES_I18N.COUNT);
      if (args.strength && args.strength.id === brewChoices.GROUND_COFFEE_ID) {
        throw withI18n(
          new Error(
            'Ground coffee is only possible in "Brew a product", one cup at a time. Pick the strength again in this card.'
          ),
          { key: 'card.ground_coffee_series' }
        );
      }
      const overrides = {};
      if (args.strength && args.strength.id) {
        const product = getDeviceProfile(args.device).products.find((p) => p.name === args.product.id);
        const strengthParam = product && product.params.find((p) => p.kind === 'coffee_strength');
        if (strengthParam) {
          if (!strengthParam.items.some((it) => it.name === args.strength.id)) {
            throw withI18n(
              new Error(`Pick the strength again in this card: "${args.strength.id}" is not available for ${product.rawName}.`),
              { key: 'card.strength_unavailable', tokens: { strength: args.strength.id, product: product.rawName } }
            );
          }
          overrides.coffee_strength = args.strength.id;
        }
      }
      const amount = waterAmount(getDeviceProfile(args.device), args.product.id, args.ml);
      if (amount !== null) overrides.water_amount = amount;
      const milk = milkTime(getDeviceProfile(args.device), args.product.id, args.milk);
      if (milk !== null) overrides[milk.kind] = milk.value;
      const temperature = temperatureChoice(getDeviceProfile(args.device), args.product.id, args.temperature, this.homey);
      if (temperature !== null) overrides.temperature = temperature;
      await args.device.startBrewSeries(args.product.id, overrides, count);
      return true;
    }));

    // Same product and strength lists as brew_product.
    seriesAction.registerArgumentAutocompleteListener('product', async (query, args) => {
      const profile = getDeviceProfile(args.device);
      const q = query.trim().toLowerCase();
      return brewChoices
        .offeredProducts(profile)
        .filter(buildsWithoutOverrides)
        .filter((p) => matchesProductQuery(profile, p, q))
        .map((p) => ({ id: p.name, name: p.rawName }));
    });

    seriesAction.registerArgumentAutocompleteListener('strength', async (query, args) => {
      if (!args.product) return [];
      const profile = getDeviceProfile(args.device);
      const product = profile.products.find((p) => p.name === args.product.id);
      const strengthParam = product && product.params.find((p) => p.kind === 'coffee_strength');
      if (!strengthParam) return [];
      const q = query.trim().toLowerCase();
      return strengthParam.items
        .map((it) => ({ id: it.name, name: strengthLabel(this.homey, it.name) }))
        .filter((c) => !q || c.id.toLowerCase().includes(q) || c.name.toLowerCase().includes(q));
    });

    seriesAction.registerArgumentAutocompleteListener('temperature', temperatureChoices);

    this.homey.flow.getActionCard('stop_brew_series').registerRunListener(async (args) => {
      args.device.stopBrewSeries();
      return true;
    });

    // brew_series_ended is fired by the device itself and needs no listener.
  }

}

module.exports = JuraConnectApp;
