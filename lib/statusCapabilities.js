'use strict';

/**
 * Status to capability values, as a pure mapping for the Bluetooth device.
 *
 * It follows the rules of _poll() in drivers/jura-machine/device.js (the WiFi
 * device), which stays as it is: which alert sets which capability, in which
 * order, and when the warning is set. The parity test
 * (test/ble-statuscaps.test.js) runs that real _poll() and compares what it
 * sets with what this module returns, so a change on either side shows up
 * there. No Homey, no I/O, no clock, and the input is never changed.
 */

// The capabilities _poll() sets from a status, in the order it sets them.
const STATUS_CAPABILITIES = Object.freeze([
  'onoff',
  'alarm_generic',
  'alarm_water',
  'alarm_beans',
  'alarm_tray',
  'alarm_tray_missing',
  'alarm_outlet_missing',
  'alarm_rear_cover_missing',
]);

// The capabilities _poll() sets from the maintenance percentages, in order.
const MAINTENANCE_CAPABILITIES = Object.freeze([
  'jura_maintenance_cleaning',
  'jura_maintenance_filter',
  'jura_maintenance_descale',
]);

// A maintenance value of 0xFF means the machine does not track that type.
const NOT_TRACKED = 0xff;

/**
 * @param {{activeAlerts: string[], errors: string[]}} status  the result of
 *   decodeAlertBits (lib/statusBits.js) or MachineStatus.parse
 * @returns {{values: Object<string, boolean>, warning: string|null}}
 *   `values` holds exactly the STATUS_CAPABILITIES, in that order. `warning`
 *   is the error names joined, or null when there are none (null means
 *   unsetWarning).
 */
function statusCapabilities(status) {
  const alerts = status.activeAlerts;
  const hasError = status.errors.length > 0;
  return {
    values: {
      // "Not in standby" -- the closest read-only analogue of power state.
      onoff: !alerts.includes('goodbye'),
      alarm_generic: hasError,
      alarm_water: alerts.includes('fill_water'),
      alarm_beans: alerts.includes('no_beans'),
      // alarm_tray is a tray that is present but full; alarm_tray_missing is
      // a tray that is not inserted at all.
      alarm_tray: ['empty_tray', 'empty_grounds'].some((name) => alerts.includes(name)),
      alarm_tray_missing: alerts.includes('insert_tray'),
      alarm_outlet_missing: alerts.includes('outlet_missing'),
      alarm_rear_cover_missing: alerts.includes('rear_cover_missing'),
    },
    warning: hasError ? status.errors.join(', ') : null,
  };
}

/**
 * @param {{cleaning: number, filterChange: number, descale: number}} maint
 *   the maintenance percentages, 0..100 or 0xFF when not tracked
 * @returns {Object<string, number>} only the tracked values, keyed by
 *   capability id, in MAINTENANCE_CAPABILITIES order. Firing the flow cards
 *   is the device's job, not this module's.
 */
function maintenanceCapabilities(maint) {
  const values = {};
  const setIfTracked = (cap, value) => {
    if (value === NOT_TRACKED) return;
    values[cap] = value;
  };
  setIfTracked('jura_maintenance_cleaning', maint.cleaning);
  setIfTracked('jura_maintenance_filter', maint.filterChange);
  setIfTracked('jura_maintenance_descale', maint.descale);
  return values;
}

module.exports = {
  STATUS_CAPABILITIES,
  MAINTENANCE_CAPABILITIES,
  statusCapabilities,
  maintenanceCapabilities,
};
