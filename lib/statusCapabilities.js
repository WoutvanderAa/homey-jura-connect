'use strict';

/**
 * Status to capability values, as a pure mapping for the Bluetooth device.
 *
 * It follows the rules of _applyStatus() and of the maintenance read in _poll()
 * in drivers/jura-machine/device.js (the WiFi device, 0.15.7), which stays as
 * it is: which alert sets which capability, in which order, and when the
 * warning is set. The parity test (test/ble-statuscaps.test.js) runs that
 * real code and compares what it sets with what this module returns, so a
 * change on either side shows up there. No Homey, no I/O, no clock, and the
 * input is never changed.
 */

// Alerts that are a normal state of the machine and no fault, whatever severity
// a profile gives them: they count for neither alarm_generic nor the warning.
// Same four names as NOT_A_FAULT_ALERTS in drivers/jura-machine/device.js:91
// (SWITCH_OFF_ALERT is 'switch_off_delay_active', device.js:81).
const NOT_A_FAULT_ALERTS = new Set([
  'switch_off_delay_active',
  'please_wait',
  'heating_up',
  'program_mode_status',
]);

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

// A maintenance value of 0xFF means the machine does not track that type. The
// WiFi device then clears the capability (device.js:1645-1650, setIfTracked)
// rather than leaving an old percentage, so this module returns null for it.
const NOT_TRACKED = 0xff;

/**
 * @param {{activeAlerts: string[], errors: string[]}} status  the result of
 *   decodeAlertBits (lib/statusBits.js) or MachineStatus.parse
 * @returns {{values: Object<string, boolean>, warning: string|null}}
 *   `values` holds exactly the STATUS_CAPABILITIES, in that order. `warning`
 *   is the error names joined, or null when there are none (null means
 *   unsetWarning). Errors that are a normal machine state (NOT_A_FAULT_ALERTS)
 *   count for neither alarm_generic nor the warning (device.js:1798-1799,
 *   1823-1833); they stay in status.activeAlerts.
 */
function statusCapabilities(status) {
  const alerts = status.activeAlerts;
  const errors = status.errors.filter((name) => !NOT_A_FAULT_ALERTS.has(name));
  const hasError = errors.length > 0;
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
    warning: hasError ? errors.join(', ') : null,
  };
}

/**
 * @param {{cleaning: number, filterChange: number, descale: number}} maint
 *   the maintenance percentages, 0..100 or 0xFF when not tracked
 * @returns {Object<string, number|null>} the three values, keyed by
 *   capability id, in MAINTENANCE_CAPABILITIES order; null for a type the
 *   machine does not track (the capability is cleared). Firing the flow cards
 *   is the device's job, not this module's.
 */
function maintenanceCapabilities(maint) {
  const values = {};
  const setIfTracked = (cap, value) => {
    values[cap] = value === NOT_TRACKED ? null : value;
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
