'use strict';

const v8 = require('v8');
const Homey = require('homey');
const { HomeyAPI } = require('homey-api');
const { DEFAULT_CONFIG, DEFAULT_RULES } = require('./lib/defaults');
const scanner = require('./lib/scanner');
const rulesLib = require('./lib/rules');
const {
  formatDuration, msUntilNextTimeOfDay, wallClockToMs, formatWallClock,
} = require('./lib/time');
const watch = require('./lib/watch');
const { trimEventLog } = require('./lib/eventLog');

const SETTINGS_KEY_CONFIG = 'config';
const SETTINGS_KEY_RULES = 'rules';
const SETTINGS_KEY_FLAG_STATE = 'flagState';
const SETTINGS_KEY_LAST_SCAN = 'lastScan';
const SETTINGS_KEY_EVENT_LOG = 'eventLog';
const SETTINGS_KEY_PROBLEM_SINCE = 'problemSince';
const SETTINGS_KEY_BATTERY_DEFAULT_MIGRATED = 'includeBatteryForReportingDefaultMigrated';
const SETTINGS_KEY_UPDATE_STATS = 'updateStats';
const SETTINGS_KEY_LAST_MEMORY_WARNING = 'lastMemoryWarning';

// How long the app-id -> app-name list is reused before it is loaded again (see _getAppNameMap).
const APP_NAMES_TTL_MS = 60 * 60 * 1000;

// Rolling per-device window of recent "it reported something" timestamps, used to derive a
// suggested "not reporting" threshold (see lib/scanner.js#computeUpdateStats) instead of the
// user guessing. 20/device keeps ~305 real devices in the same order of magnitude as what's
// already persisted (lastScan + eventLog together).
const MAX_UPDATE_STATS_ENTRIES = 20;

// An auto-test (see _runAutoTests) re-sends a capability's own value, which bumps its
// lastUpdated like a real report. A timestamp from the start of the test until this long after
// its end is therefore the test's own echo and never counts as a report in _recordUpdateStat.
const AUTO_TEST_ECHO_MS = 30 * 1000;

// Capabilities safe to re-set with their own current value as a reachability test:
// this round-trips to the hardware (so a failure means the device is truly unreachable)
// without producing a perceptible state change, unlike toggling on/off for real. Limited
// to continuous/numeric setpoints - deliberately excludes enum-style capabilities like
// windowcoverings_state ("up"/"down"/"idle"), where re-sending the current value isn't
// guaranteed to be a no-op on every driver and could re-trigger real motion. These are
// base ids - _findTestCapability also matches multi-instance variants of them (e.g. a
// siren's "onoff.siren"), not just an exact "onoff".
const TESTABLE_CAPABILITIES = ['onoff', 'dim', 'windowcoverings_set', 'target_temperature', 'volume_set'];

// Matches the capabilities lib/scanner.js itself treats as battery-relevant (percentage
// or alarm) - used to hide battery-related settings for devices that have neither.
const BATTERY_CAPABILITIES = ['measure_battery', 'alarm_battery'];

// Config key that switches Timeline entries on/off per problem category (recoveries use
// their category's key too) - see _notifyTimeline.
const TIMELINE_CATEGORY_CONFIG_KEYS = {
  unavailable: 'timelineIncludesUnavailable',
  notReporting: 'timelineIncludesNotReporting',
  lowBattery: 'timelineIncludesLowBattery',
  alarm: 'timelineIncludesAlarm',
};

// How often to check the HomeyAPI realtime socket and resync availability, independent
// of the scan interval (which the user can disable entirely) - see _checkRealtimeConnection.
const REALTIME_HEALTHCHECK_MS = 5 * 60 * 1000;

// Caps how many device names are spelled out in a summary trigger's "devices" token /
// timeline excerpt. There's no known hard limit on Flow token length, but an unbounded
// comma list (e.g. 80 devices going offline at once) is unreadable either way - `count`
// still reflects the true total, this is purely about keeping the text usable.
const MAX_NAMES_IN_LIST = 10;

function formatNameList(names, homey) {
  if (names.length <= MAX_NAMES_IN_LIST) return names.join(', ');
  const shown = names.slice(0, MAX_NAMES_IN_LIST);
  const more = homey.__('backend.andMore', { count: names.length - MAX_NAMES_IN_LIST });
  return `${shown.join(', ')} … ${more}`;
}

// setTimeout can't take more than ~24.8 days - a longer global pause re-arms itself.
const MAX_TIMEOUT_MS = 2147483647;

// "Value hasn't changed for N minutes" trigger: which freeze has already been announced
// (watch key -> the value's last-changed time), so a restart doesn't announce it again.
const SETTINGS_KEY_VALUE_WATCH_FIRED = 'valueWatchFired';
// Flows are re-read this often as a safety net (the card's own "update" event is the fast path).
const VALUE_WATCH_RESYNC_MS = 5 * 60 * 1000;
// Look again after this long when a device couldn't be read.
const VALUE_WATCH_RETRY_MS = 10 * 60 * 1000;
// ... or is paused/excluded (silent meanwhile; a pause can last months, so don't poll every minute).
const VALUE_WATCH_PAUSED_RETRY_MS = 5 * 60 * 1000;
// Frozen and already announced: look again at most this rarely (a missed realtime event is the only reason to).
const VALUE_WATCH_MIN_RECHECK_MS = 5 * 60 * 1000;

// Longest global pause accepted - past this it is a typo, not a pause.
const MAX_GLOBAL_PAUSE_MS = 365 * 24 * 3600 * 1000;

// The Settings UI's <input min="..."> is a client-side hint only - it doesn't stop a
// negative/NaN value from being typed or POSTed directly. These guard the numbers that
// feed threshold math in lib/scanner.js, where e.g. a negative "hours" would make a
// device permanently show as not-reporting regardless of when it last updated. Only used
// for the global config (defaults, not nullable) - the per-device rule equivalents
// (positiveNumberOrNull etc.) live in lib/rules.js alongside the rest of the rule
// sanitizing whitelist.
function positiveNumberOrDefault(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// Unlike positiveNumberOrDefault above, 0 is a valid, meaningful value here ("no delay,
// confirm instantly") rather than "unset".
function nonNegativeNumberOrDefault(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

// Clamps the Recommendations tab's configurable safety-margin multiplier (see
// lib/scanner.js#computeUpdateStats). Below 1.0 would suggest a threshold shorter than a
// gap already observed - guaranteed to immediately re-flag the device, the opposite of
// what this setting is for. Capped at 5.0 as a sanity ceiling - past that the suggestion
// stops being "worst gap + headroom" and is almost certainly a typo. Rounded to 2 decimals
// to match the Settings UI's step="0.01" input and avoid float precision creep across saves.
function safetyFactorOrDefault(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.round(Math.min(5, Math.max(1, n)) * 100) / 100;
}

// Whitelists config.recommendationBasis (see lib/scanner.js#computeUpdateStats) to exactly
// 'max'/'avg' - anything else (missing, a stray value) falls back rather than being stored
// verbatim, same "client input is a hint only" reasoning as the numeric guards above.
function basisOrDefault(value, fallback) {
  if (value === 'avg' || value === 'max') return value;
  return fallback;
}

// One-time migration: the per-device override used to be "days until offline"
// (notReportingDays), now it's hours (notReportingHours) to match the base threshold.
function migrateRuleToHours(rule) {
  if (rule.notReportingDays == null) return rule;
  const { notReportingDays, ...rest } = rule;
  return { ...rest, notReportingHours: notReportingDays * 24 };
}

// One-time migration: includeBatteryForReporting shipped in 1.9.35 defaulting to false,
// and the Settings UI client wrote that `false` onto every rule it saved regardless of
// whether the user ever touched that particular field. The default has since flipped to
// true, so a blanket `false` inherited from 1.9.35 needs clearing once, otherwise every
// existing rule would look like a deliberate per-device opt-out. Guarded by
// SETTINGS_KEY_BATTERY_DEFAULT_MIGRATED so a `false` a user sets afterward, for real,
// isn't wiped again on the next restart.
function migrateIncludeBatteryDefault(rule) {
  if (rule.includeBatteryForReporting !== false) return rule;
  const { includeBatteryForReporting, ...rest } = rule;
  return rest;
}

class DeviceWatchdogApp extends Homey.App {

  async onInit() {
    this.log('Device Watchdog initialized');
    this._watchMemory();

    this.config = { ...DEFAULT_CONFIG, ...(this.homey.settings.get(SETTINGS_KEY_CONFIG) || {}) };
    this._setRules((this.homey.settings.get(SETTINGS_KEY_RULES) || DEFAULT_RULES).map(migrateRuleToHours));
    if (!this.homey.settings.get(SETTINGS_KEY_BATTERY_DEFAULT_MIGRATED)) {
      this._setRules(this.rules.map(migrateIncludeBatteryDefault));
      this.homey.settings.set(SETTINGS_KEY_BATTERY_DEFAULT_MIGRATED, true);
    }
    this.homey.settings.set(SETTINGS_KEY_RULES, this.rules);
    this.flagState = this.homey.settings.get(SETTINGS_KEY_FLAG_STATE)
      // lowBatteryConfirmed is the delay-gated subset of lowBattery (see
      // _getLowBatteryDelaySeconds / _fireEdgeTriggers) - kept separate so a device isn't
      // re-fired every scan once confirmed, and so a settings file saved by an older
      // version (with no lowBatteryConfirmed key at all) starts everyone unconfirmed
      // rather than crashing on a missing array.
      || { notReporting: [], lowBattery: [], lowBatteryConfirmed: [] };
    // "Watch alarms" (added later): a flagState/problemSince saved by an older version has
    // no alarm key - start it empty instead of crashing on a missing array/map.
    if (!Array.isArray(this.flagState.alarm)) this.flagState.alarm = [];
    // Since-when each device entered a problem category (widget detail view) - keyed by
    // device id, cleared once the device leaves that category again. Separate from
    // flagState (which only needs the current set, not when it started).
    this.problemSince = this.homey.settings.get(SETTINGS_KEY_PROBLEM_SINCE)
      || { notReporting: {}, lowBattery: {}, unavailable: {} };
    if (!this.problemSince.alarm) this.problemSince.alarm = {};
    this.lastScan = this.homey.settings.get(SETTINGS_KEY_LAST_SCAN) || null;
    // Seeded from whatever was already on disk, so the first scan after a restart
    // doesn't write again if nothing actually changed while the app was down.
    this._lastPersistedScanSignature = this._scanSignature(this.lastScan);
    this.eventLog = this.homey.settings.get(SETTINGS_KEY_EVENT_LOG) || [];
    // { [deviceId]: { entries: [{ts, capId}, ...], maxGapMs, firstSeenTs } }, entries oldest
    // first and capped at MAX_UPDATE_STATS_ENTRIES - see _recordUpdateStat. maxGapMs is the
    // largest gap ever observed for this device, tracked separately from `entries` on
    // purpose: a chatty device's entries only span its last ~20 updates (minutes, for
    // something that reports every minute), so a long-but-real quiet spell (e.g. a monitored
    // PC being off overnight) would otherwise scroll back out of the window the next morning
    // and the recommendation would quietly forget it ever happened. firstSeenTs is the
    // timestamp of the very first entry ever recorded for this device - used by the
    // Recommendations tab's "minimum observation period" filter, so a device isn't trusted
    // with a recommendation just because it happened to produce 5 updates in its first ten
    // minutes. Neither maxGapMs nor firstSeenTs ever change on their own - only the manual
    // "reset stats" button clears them.
    this._updateStats = this.homey.settings.get(SETTINGS_KEY_UPDATE_STATS) || {};
    // One-off migration: pre-release entries were a bare array (or even bare numbers before
    // capId tracking) before maxGapMs/firstSeenTs tracking was added. Never shipped/
    // published, but this Homey already has some on disk from earlier this session - upgrade
    // in place, and reconstruct maxGapMs/firstSeenTs from whatever history is still in the
    // (short) entries list rather than starting back at null (firstSeenTs reconstructed this
    // way is a best-effort underestimate for a chatty device whose true first entry has
    // already scrolled out of the capped list - acceptable, it only makes the "minimum
    // observation period" filter slightly more conservative, never less).
    for (const id of Object.keys(this._updateStats)) {
      const raw = this._updateStats[id];
      let entries;
      if (Array.isArray(raw)) {
        entries = raw.map((entry) => (typeof entry === 'number' ? { ts: entry, capId: null } : entry));
      } else {
        entries = (raw && Array.isArray(raw.entries)) ? raw.entries : [];
      }
      let maxGapMs = (raw && typeof raw.maxGapMs === 'number') ? raw.maxGapMs : null;
      for (let i = 1; i < entries.length; i += 1) {
        const gap = entries[i].ts - entries[i - 1].ts;
        if (maxGapMs === null || gap > maxGapMs) maxGapMs = gap;
      }
      const firstSeenTs = (raw && typeof raw.firstSeenTs === 'number')
        ? raw.firstSeenTs
        : (entries.length ? entries[0].ts : null);
      this._updateStats[id] = {
        entries, maxGapMs, firstSeenTs, ...(raw && raw.autoTest ? { autoTest: raw.autoTest } : {}),
      };
    }
    this._updateStatsDirty = false;

    this._zoneMap = {};
    this._availabilityMap = new Map();
    // deviceId -> current name, kept from realtime updates/scans/priming: the virtual device shows
    // the name of the latest problem device, and the scan snapshot (lastScan) holds ids only.
    this._deviceNames = new Map();
    // deviceId -> connection (scanner.deviceConnection), for the checks that only have an id.
    this._deviceConnections = new Map();
    this._intervalTimer = null;
    this._startupGraceTimer = null;
    this._globalPauseTimer = null;
    // key -> { key, deviceId, capabilityId, durationMs, timer, lastChangedMs } - see _syncValueWatchers
    this._valueWatchers = new Map();
    this._valueWatchFired = this.homey.settings.get(SETTINGS_KEY_VALUE_WATCH_FIRED) || {};
    this._scanPromise = null;
    this._unavailableBatch = new Set();
    this._unavailableBatchTimer = null;
    this._availableAgainBatch = new Map();
    this._availableAgainBatchTimer = null;
    // deviceId -> when a live "available -> unavailable" transition was seen (not primed at
    // startup), so the recovery can report how long the device was down.
    this._unavailableStartedAt = new Map();
    this._pendingUnavailableTimers = new Map();
    this._confirmedUnavailable = new Set();

    this._registerFlowCards();

    try {
      await this._ensureApi();
    } catch (err) {
      this.error('Konnte HomeyAPI nicht initialisieren:', err);
    }

    this._scheduleInterval({ runImmediately: true });
    this._scheduleGlobalPauseEnd();

    this._syncValueWatchers().catch((err) => this.error('Wert-Überwachung konnte nicht starten:', err));
    this.homey.setInterval(() => {
      this._syncValueWatchers().catch((err) => this.error('Wert-Überwachung: Abgleich fehlgeschlagen:', err));
    }, VALUE_WATCH_RESYNC_MS);

    // Independent safety net for the realtime socket: runs regardless of whether the
    // interval scan is enabled, so "unavailable" tracking stays correct even with
    // automatic scanning turned off. See _checkRealtimeConnection for what it catches.
    this.homey.setInterval(() => {
      this._checkRealtimeConnection().catch((err) => this.error('Realtime-Healthcheck fehlgeschlagen:', err));
    }, REALTIME_HEALTHCHECK_MS);
  }

  // Homey warns an app that uses too much memory and stops it when that goes on. A diagnostic
  // report then only says "Memory Warning Limit Reached", without a time or a cause - so every
  // warning is logged with what the app did last, and kept in the settings so that it can still
  // be read after Homey restarted the app.
  _watchMemory() {
    this._startedAt = Date.now();
    this._activity = {};

    const previous = this.homey.settings.get(SETTINGS_KEY_LAST_MEMORY_WARNING);
    if (previous) this.log(`Letzte Speicherwarnung vor diesem Start: ${previous}`);

    this.homey.on('memwarn', (data) => {
      const { count, limit } = data || {};
      const text = `${new Date().toISOString()} Warnung ${count ?? '?'}/${limit ?? '?'}, ${this._memoryText()}, `
        + `App läuft seit ${formatDuration(Date.now() - this._startedAt)}, ${this._activityText()}`;
      this.log(`Speicherwarnung von Homey: ${text}`);
      this.homey.settings.set(SETTINGS_KEY_LAST_MEMORY_WARNING, text);
    });
  }

  // process.memoryUsage() is not available to apps on a Homey (it throws), v8's own numbers are.
  _memoryText() {
    const mb = (bytes) => Math.round(bytes / 1048576);
    const heap = v8.getHeapStatistics();
    return `Heap ${mb(heap.used_heap_size)}/${mb(heap.total_heap_size)} MB, extern ${mb(heap.external_memory)} MB`;
  }

  _noteActivity(kind) {
    if (!this._activity) this._activity = {};
    const entry = this._activity[kind] || { count: 0, lastAt: null };
    this._activity[kind] = { count: entry.count + 1, lastAt: Date.now() };
  }

  _activityText() {
    const parts = Object.entries(this._activity || {})
      .map(([kind, { count, lastAt }]) => `${kind} ${count}x (zuletzt vor ${Math.round((Date.now() - lastAt) / 1000)} s)`);
    return parts.length ? parts.join(', ') : 'noch keine Aktivität';
  }

  // The virtual Watchdog device itself is just another device as far as HomeyAPI is
  // concerned - excluded everywhere devices are gathered so it never monitors itself
  // (its own capabilities are driven purely by _updateWatchdogDevice, not real sensor
  // data, so "not reporting"/battery checks on it would be meaningless noise).
  _isOwnDevice(device) {
    return !!device && device.ownerUri === `homey:app:${this.homey.manifest.id}`;
  }

  // The homey-api socket does auto-reconnect at the transport level, but that's opaque
  // to us and never replays events missed while disconnected. This periodically (a)
  // makes sure we're actually connected, reconnecting explicitly if not, and (b) always
  // re-syncs availability afterwards so a silently-missed transition still gets caught -
  // both cheaper and more reliable than trying to hook into internal socket events.
  async _checkRealtimeConnection() {
    await this._ensureApi();

    if (!this.api.devices.isConnected()) {
      this.log('Realtime-Verbindung getrennt, verbinde neu...');
      await this.api.devices.connect();
    }
    this._listenRealtime(); // no-op unless the very first connection failed

    await this._reconcileAvailability();
  }

  // Re-checks every device's availability against our cached map and fires the same
  // edge-trigger logic as a live realtime event for anything that changed while we
  // weren't watching (missed socket event, or the socket having been down).
  async _reconcileAvailability() {
    const devices = await this.api.devices.getDevices();
    for (const device of Object.values(devices)) {
      if (this._isOwnDevice(device)) continue;
      this._handleDeviceUpdate(device);
    }
  }

  // ---------------------------------------------------------------------
  // Flow cards
  // ---------------------------------------------------------------------

  _registerFlowCards() {
    this.homey.flow.getActionCard('run_scan').registerRunListener(async () => {
      await this.runScan('flow');
      return true;
    });

    this.homey.flow.getActionCard('get_problem_devices')
      .registerRunListener(async (args) => {
        const ids = this._currentProblemIds(args.problem);
        return { count: ids.length, devices: this._allNames(ids) };
      });

    this._triggerNotReporting = this.homey.flow.getTriggerCard('device_not_reporting')
      .registerRunListener(this._deviceArgMatches)
      .registerArgumentAutocompleteListener('target_device', this._deviceAutocomplete.bind(this));
    this._triggerBatteryLow = this.homey.flow.getTriggerCard('device_battery_low')
      .registerRunListener(this._deviceArgMatches)
      .registerArgumentAutocompleteListener('target_device', this._deviceAutocomplete.bind(this));
    this._triggerAlarmActive = this.homey.flow.getTriggerCard('device_alarm_active')
      .registerRunListener(this._deviceArgMatches)
      .registerArgumentAutocompleteListener('target_device', this._deviceAutocomplete.bind(this));
    this._triggerUnavailable = this.homey.flow.getTriggerCard('device_unavailable')
      .registerRunListener(this._deviceArgMatches)
      .registerArgumentAutocompleteListener('target_device', this._deviceAutocomplete.bind(this));
    this._triggerTestSucceeded = this.homey.flow.getTriggerCard('device_test_succeeded')
      .registerRunListener(this._deviceArgMatches)
      .registerArgumentAutocompleteListener('target_device', this._deviceAutocomplete.bind(this));
    this._triggerTestFailed = this.homey.flow.getTriggerCard('device_test_failed')
      .registerRunListener(this._deviceArgMatches)
      .registerArgumentAutocompleteListener('target_device', this._deviceAutocomplete.bind(this));

    this.homey.flow.getActionCard('test_device')
      .registerRunListener(async (args) => {
        await this.testDevice(args.device.id);
        return true;
      })
      .registerArgumentAutocompleteListener('device', this._testableDeviceAutocomplete.bind(this));

    this.homey.flow.getActionCard('pause_device')
      .registerRunListener(async (args) => {
        await this.pauseDevice(args.device.id, args.date, { rescanNow: !!args.rescanNow });
        return true;
      })
      .registerArgumentAutocompleteListener('device', this._deviceAutocomplete.bind(this));

    // Same backend action as pause_device, but the date arg is plain text (not the
    // native date-picker type) - Homey's flow tokens are only ever typed as
    // string/number/boolean/image, so a "date"-typed argument can't accept a dropped-in
    // token/variable the way a text argument reliably can. This card trades the native
    // picker for that flexibility.
    this.homey.flow.getActionCard('pause_device_variable')
      .registerRunListener(async (args) => {
        await this.pauseDevice(args.device.id, args.date, { rescanNow: !!args.rescanNow });
        return true;
      })
      .registerArgumentAutocompleteListener('device', this._deviceAutocomplete.bind(this));

    // Native date picker + native time picker (Homey's date argument alone can't carry a time).
    this.homey.flow.getActionCard('pause_device_datetime')
      .registerRunListener(async (args) => {
        await this.pauseDevice(
          args.device.id,
          rulesLib.combineDateAndTime(args.date, args.time),
          { rescanNow: !!args.rescanNow },
        );
        return true;
      })
      .registerArgumentAutocompleteListener('device', this._deviceAutocomplete.bind(this));

    // No end date: stays paused until "Resume device" runs (or the pause is cleared in the
    // Devices tab). Stored as the far-future date PAUSE_UNTIL_RESUMED, see lib/rules.js.
    this.homey.flow.getActionCard('pause_device_indefinite')
      .registerRunListener(async (args) => {
        await this.pauseDevice(args.device.id, rulesLib.PAUSE_UNTIL_RESUMED, { rescanNow: !!args.rescanNow });
        return true;
      })
      .registerArgumentAutocompleteListener('device', this._deviceAutocomplete.bind(this));

    this.homey.flow.getActionCard('resume_device')
      .registerRunListener(async (args) => {
        await this.pauseDevice(args.device.id, null);
        return true;
      })
      .registerArgumentAutocompleteListener('device', this._deviceAutocomplete.bind(this));

    // Global pause - see isGloballyPaused.
    this.homey.flow.getActionCard('pause_all_for')
      .registerRunListener(async (args) => {
        await this.pauseGlobalFor(args.amount, args.unit);
        return true;
      });
    this.homey.flow.getActionCard('pause_all_until_time')
      .registerRunListener(async (args) => {
        await this.pauseGlobalUntilTime(args.time);
        return true;
      });
    this.homey.flow.getActionCard('resume_all')
      .registerRunListener(async () => {
        await this.resumeGlobal();
        return true;
      });
    this.homey.flow.getConditionCard('watchdog_is_paused')
      .registerRunListener(async () => this.isGloballyPaused());

    // "Value of [value] of [device] hasn't changed for N minutes" - fired by the value watchers.
    this._triggerValueUnchanged = this.homey.flow.getTriggerCard('value_unchanged')
      .registerRunListener(async (args, state) => watch.watchMatches(args, state))
      .registerArgumentAutocompleteListener('device', this._deviceAutocomplete.bind(this))
      .registerArgumentAutocompleteListener('capability', this._capabilityAutocomplete.bind(this));
    this._triggerValueUnchanged.on('update', () => {
      this._syncValueWatchers().catch((err) => this.error('Wert-Überwachung: Abgleich fehlgeschlagen:', err));
    });

    // Summary triggers: fire once per batch (scan, or realtime debounce window) with
    // every newly-affected device bundled into count/devices tokens, so a Flow doesn't
    // fire N times in a row when N devices break at once.
    this._triggerNotReportingSummary = this.homey.flow.getTriggerCard('devices_not_reporting_summary');
    this._triggerBatteryLowSummary = this.homey.flow.getTriggerCard('devices_low_battery_summary');
    this._triggerUnavailableSummary = this.homey.flow.getTriggerCard('devices_unavailable_summary');

    // Recovery counterparts - same batching idea, opposite direction (see forum request:
    // dashboard users want to reset a "problem" indicator once a device heals, not just set it).
    this._triggerAvailableAgainSummary = this.homey.flow.getTriggerCard('devices_available_again_summary');
    this._triggerReportingAgainSummary = this.homey.flow.getTriggerCard('devices_reporting_again_summary');
    this._triggerBatteryOkAgainSummary = this.homey.flow.getTriggerCard('devices_battery_ok_again_summary');

    // "Watch alarms" (opt-in per device): same scan-batched shape as the summaries above.
    this._triggerAlarmSummary = this.homey.flow.getTriggerCard('devices_alarm_summary');
    this._triggerAlarmClearedSummary = this.homey.flow.getTriggerCard('devices_alarm_cleared_summary');

    this.homey.flow.getConditionCard('device_is_unavailable')
      .registerRunListener(async (args) => this._confirmedUnavailable.has(args.device.id)
        && this._isMonitored(args.device.id))
      .registerArgumentAutocompleteListener('device', this._deviceAutocomplete.bind(this));

    this.homey.flow.getConditionCard('device_is_not_reporting')
      .registerRunListener(async (args) => (this.lastScan?.notReporting || []).includes(args.device.id))
      .registerArgumentAutocompleteListener('device', this._deviceAutocomplete.bind(this));

    this.homey.flow.getConditionCard('device_has_low_battery')
      .registerRunListener(async (args) => (this.lastScan?.lowBattery || []).includes(args.device.id))
      .registerArgumentAutocompleteListener('device', this._deviceAutocomplete.bind(this));

    this.homey.flow.getConditionCard('device_has_active_alarm')
      .registerRunListener(async (args) => this._alarmIds().includes(args.device.id))
      .registerArgumentAutocompleteListener('device', this._deviceAutocomplete.bind(this));

    this.homey.flow.getConditionCard('device_is_paused')
      .registerRunListener(async (args) => {
        const { rule } = scanner.findRuleIndexed({ id: args.device.id }, this._ruleIndex);
        return scanner.isRulePaused(rule, this._timeZone());
      })
      .registerArgumentAutocompleteListener('device', this._deviceAutocomplete.bind(this));

    // "Any device" variants: no device picker, for flows hung off the summary triggers
    // where the specific device isn't known up front. Same filtering/source as the
    // per-category counts already shown on the virtual device and widget.
    this.homey.flow.getConditionCard('any_device_is_unavailable')
      .registerRunListener(async () => this._countUnavailable() > 0);

    this.homey.flow.getConditionCard('any_device_is_not_reporting')
      .registerRunListener(async () => this._countedNotReportingIds().length > 0);

    this.homey.flow.getConditionCard('any_device_has_low_battery')
      .registerRunListener(async () => (this.lastScan?.lowBattery || []).length > 0);

    this.homey.flow.getConditionCard('any_device_has_active_alarm')
      .registerRunListener(async () => this._alarmIds().length > 0);
  }

  // Required device-picker arg shared by the per-device triggers: fires only for the
  // selected device. Broadcasting to any device is handled by the separate summary
  // triggers (devices_*_summary) instead, so there's no ambiguous "leave it empty" mode.
  async _deviceArgMatches(args, state) {
    return args.target_device.id === state.deviceId;
  }

  async _deviceAutocomplete(query) {
    await this._ensureApi();
    const devices = await this.api.devices.getDevices();
    const q = (query || '').toLowerCase();

    return Object.values(devices)
      .filter((d) => !this._isOwnDevice(d) && (!q || d.name.toLowerCase().includes(q)))
      .map((d) => ({ id: d.id, name: d.name }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  // Same as _deviceAutocomplete, but only offers devices testDevice() could actually
  // succeed on - picking anything else from "Test device reachability" would just
  // always fail with "no testable capability available".
  async _testableDeviceAutocomplete(query) {
    await this._ensureApi();
    const devices = await this.api.devices.getDevices();
    const q = (query || '').toLowerCase();

    return Object.values(devices)
      .filter((d) => !this._isOwnDevice(d)
        && this._findTestCapability(d) !== null
        && (!q || d.name.toLowerCase().includes(q)))
      .map((d) => ({ id: d.id, name: d.name }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  _notifyTimeline(excerpt, category) {
    if (!this.config.timelineNotifications) return;
    if (this.config[TIMELINE_CATEGORY_CONFIG_KEYS[category]] === false) return;
    this.homey.notifications.createNotification({ excerpt })
      .catch((err) => this.error('Timeline-Meldung fehlgeschlagen:', err));
  }

  // Verlauf-Tab: records the same edge-triggered events that already fire the Flow
  // triggers / timeline notice, so problems can be traced back after the fact.
  _recordEvent(type, { device, zone, detail } = {}) {
    this.eventLog.unshift({
      ts: Date.now(), type, device: device || '', zone: zone || '', detail: detail || null,
    });
    // Rolling cap - keeps homey.settings from growing unbounded.
    this.eventLog = trimEventLog(this.eventLog);
    this.homey.settings.set(SETTINGS_KEY_EVENT_LOG, this.eventLog);
  }

  getLog() {
    return this.eventLog;
  }

  clearLog() {
    this.eventLog = [];
    this.homey.settings.set(SETTINGS_KEY_EVENT_LOG, this.eventLog);
    return this.eventLog;
  }

  // Manual escape hatch for the reporting-frequency history (see _recordUpdateStat) -
  // everything rebuilds itself from the next real update per device, so this is safe/cheap,
  // just a way to force a clean slate (e.g. after a device's actual reporting behaviour
  // changed for good, so old samples would only skew the recommendation).
  resetUpdateStats() {
    this._updateStats = {};
    this._updateStatsDirty = false;
    this.homey.settings.set(SETTINGS_KEY_UPDATE_STATS, this._updateStats);
    return this._updateStats;
  }

  // ---------------------------------------------------------------------
  // Realtime availability ("device_unavailable" trigger, delayed by the
  // configurable grace period - see _getUnavailableDelaySeconds)
  // ---------------------------------------------------------------------

  async _primeAvailabilityMap() {
    const devices = await this.api.devices.getDevices();
    const zones = await this.api.zones.getZones();
    this._zoneMap = Object.fromEntries(Object.values(zones).map((z) => [z.id, z.name]));

    this._availabilityMap.clear();
    this._confirmedUnavailable.clear();
    for (const device of Object.values(devices)) {
      if (this._isOwnDevice(device)) continue;
      const isAvailable = device.available !== false;
      this._availabilityMap.set(device.id, isAvailable);
      if (device.name) this._deviceNames.set(device.id, device.name);
      this._deviceConnections.set(device.id, scanner.deviceConnection(device));
      if (!isAvailable) {
        // Already down at startup - route through the same grace period a live
        // transition would get, so a Homey/app restart doesn't instantly count devices
        // that are simply still reconnecting. Confirmation is silent either way (no
        // trigger/log/timeline) since this isn't a transition we actually witnessed.
        const delaySeconds = this._getUnavailableDelaySeconds(device.id);
        if (delaySeconds > 0) {
          this._scheduleUnavailableConfirmation(device, delaySeconds, true);
        } else {
          this._confirmUnavailable(device, true);
        }
      }
    }

    // Prune "since" bookkeeping for anything that recovered while we weren't watching
    // (API was down, so _handleDeviceUpdate's own recovery cleanup never ran for it) -
    // otherwise the stale timestamp from that old outage would resurface the next time
    // this same device goes unavailable again (see _confirmUnavailable's "already
    // tracked, don't overwrite" guard).
    for (const id of Object.keys(this.problemSince.unavailable)) {
      if (!this._confirmedUnavailable.has(id) && !this._pendingUnavailableTimers.has(id)) {
        delete this.problemSince.unavailable[id];
      }
    }
    this._persistProblemSince();
  }

  async _connectRealtime() {
    await this.api.devices.connect();
    this._listenRealtime();
  }

  _listenRealtime() {
    if (!this._needsListener) return;
    this._needsListener = false;
    this.api.devices.on('device.update', (device) => this._handleDeviceUpdate(device));
  }

  _handleDeviceUpdate(device) {
    if (!device || !device.id || this._isOwnDevice(device)) return;

    const wasAvailable = this._availabilityMap.get(device.id);
    const isAvailable = device.available !== false;
    this._availabilityMap.set(device.id, isAvailable);
    if (device.name) this._deviceNames.set(device.id, device.name);
    // A partial live update without flags must not turn a Zigbee device into "other".
    if (Array.isArray(device.flags) || !this._deviceConnections.has(device.id)) {
      this._deviceConnections.set(device.id, scanner.deviceConnection(device));
    }

    if (wasAvailable === true && isAvailable === false) {
      this._unavailableStartedAt.set(device.id, Date.now());
      const delaySeconds = this._getUnavailableDelaySeconds(device.id);
      if (delaySeconds > 0) {
        this._scheduleUnavailableConfirmation(device, delaySeconds);
      } else {
        this._confirmUnavailable(device);
      }
    }

    if (isAvailable === true) {
      // Recovery is never delayed - if it came back before the grace period elapsed,
      // this cancels the pending confirmation and nothing ever fired for it. If it was
      // already confirmed, clear that immediately (good news shouldn't wait either).
      this._cancelPendingUnavailableConfirmation(device.id);
      const wentDownAt = this._unavailableStartedAt.get(device.id);
      this._unavailableStartedAt.delete(device.id);
      if (this._confirmedUnavailable.delete(device.id)) {
        delete this.problemSince.unavailable[device.id];
        this._persistProblemSince();
        this._updateWatchdogDevice({ unavailableCount: this._countUnavailable() })
          .catch((err) => this.error('Watchdog-Gerät-Update fehlgeschlagen:', err));
        // Positive counterpart to the 'unavailable' entry recorded in _confirmUnavailable -
        // requested on the forum, so the log shows recoveries, not just problems. Mirrors
        // the same exclusion check _confirmUnavailable uses for the 'unavailable' entry
        // (see forum report: excluded devices were getting recovery log lines too).
        if (!this._isExcludedFromUnavailable(device.id)) {
          const zoneName = device.zone ? (this._zoneMap[device.zone] || '') : '';
          this._recordEvent('available', { device: device.name, zone: zoneName });
          this._queueAvailableAgainSummary(device.name || '', wentDownAt === undefined ? null : Date.now() - wentDownAt);
        }
      }
    }

    this._recordUpdateStat(device);
    this._onWatchedDeviceUpdate(device);
  }

  // Appends this device's freshest capability timestamp to its rolling update-stats window,
  // if it's actually newer than the last one recorded - this fires on every scan pass too
  // (see _runScanInternal), not just genuine realtime changes, so the dedupe check matters.
  // Records which capability was freshest too (not just when), so the Settings UI can show
  // what actually reported, not just a bare timestamp.
  _recordUpdateStat(device) {
    if (!scanner.canCheckStaleness(device)) return;

    // Mirrors the same includeBatteryForReporting exclusion computeDeviceStatus applies
    // (lib/scanner.js:233-240) - without this, a device the user explicitly opted out of
    // counting battery updates toward "not reporting" would still have its stats/
    // recommendation skewed by a battery that reports independently of the actual (frozen)
    // sensor value, exactly the scenario that toggle exists to guard against.
    const { rule } = scanner.findRuleIndexed({ id: device.id }, this._ruleIndex);
    const includeBattery = rule ? rule.includeBatteryForReporting !== false : true;

    // The last auto-test's own write (see AUTO_TEST_ECHO_MS) must not count as a report: it
    // would hide the true gap on exactly the devices whose threshold most needs raising. The
    // window is kept with the stats, because the capability keeps carrying that timestamp until
    // the device really reports again - over many scans, and over an app restart.
    const autoTest = this._updateStats[device.id]?.autoTest;

    let freshest = null;
    let freshestCapId = null;
    for (const [capId, cap] of Object.entries(device.capabilitiesObj || {})) {
      if (!cap || !cap.lastUpdated) continue;
      if (!includeBattery && BATTERY_CAPABILITIES.includes(String(capId).split('.')[0])) continue;
      const time = new Date(cap.lastUpdated).getTime();
      if (autoTest && capId === autoTest.capId && time >= autoTest.from && time <= autoTest.to) continue;
      if (Number.isFinite(time) && (freshest === null || time > freshest)) {
        freshest = time;
        freshestCapId = capId;
      }
    }

    if (freshest === null) return;

    const bucket = this._updateStats[device.id] || { entries: [], maxGapMs: null, firstSeenTs: null };
    const { entries } = bucket;
    const last = entries.length ? entries[entries.length - 1] : null;
    if (last && freshest <= last.ts) return;

    // Track the all-time max gap here, not just derived from `entries` at read time - see
    // the field comment on this._updateStats above for why that distinction matters.
    if (last) {
      const gap = freshest - last.ts;
      if (bucket.maxGapMs === null || gap > bucket.maxGapMs) bucket.maxGapMs = gap;
    }
    if (bucket.firstSeenTs === null) bucket.firstSeenTs = freshest;

    entries.push({ ts: freshest, capId: freshestCapId });
    if (entries.length > MAX_UPDATE_STATS_ENTRIES) entries.shift();
    this._updateStats[device.id] = bucket;
    this._updateStatsDirty = true;
  }

  _getUnavailableDelaySeconds(deviceId) {
    const { rule } = scanner.findRuleIndexed({ id: deviceId }, this._ruleIndex);
    const override = rule?.unavailableDelaySeconds;
    return (override != null ? override : this.config.unavailableDelaySeconds) || 0;
  }

  // Same idea as _getUnavailableDelaySeconds above, for the low-battery grace period -
  // see lowBatteryDelaySeconds in lib/defaults.js.
  _getLowBatteryDelaySeconds(deviceId) {
    const { rule } = scanner.findRuleIndexed({ id: deviceId }, this._ruleIndex);
    const override = rule?.lowBatteryDelaySeconds;
    return (override != null ? override : this.config.lowBatteryDelaySeconds) || 0;
  }

  // Same idea again, for the Recommendations basis/safety-factor pair - lets a device type
  // that needs a different combo (e.g. an event-driven alarm_contact under 'avg' basis with
  // a much higher factor) override the global default without affecting every other device.
  _getRecommendationSafetyFactor(deviceId) {
    const { rule } = scanner.findRuleIndexed({ id: deviceId }, this._ruleIndex);
    const override = rule?.recommendationSafetyFactor;
    return override != null ? override : this.config.recommendationSafetyFactor;
  }

  _getRecommendationBasis(deviceId) {
    const { rule } = scanner.findRuleIndexed({ id: deviceId }, this._ruleIndex);
    const override = rule?.recommendationBasis;
    return override != null ? override : this.config.recommendationBasis;
  }

  _scheduleUnavailableConfirmation(device, delaySeconds, silent) {
    this._cancelPendingUnavailableConfirmation(device.id);
    const timer = this.homey.setTimeout(() => {
      this._pendingUnavailableTimers.delete(device.id);
      // Re-check current state - only proceed if it's still down after the grace period.
      if (this._availabilityMap.get(device.id) === false) this._confirmUnavailable(device, silent);
    }, delaySeconds * 1000);
    this._pendingUnavailableTimers.set(device.id, timer);
  }

  _cancelPendingUnavailableConfirmation(deviceId) {
    const timer = this._pendingUnavailableTimers.get(deviceId);
    if (timer) {
      this.homey.clearTimeout(timer);
      this._pendingUnavailableTimers.delete(deviceId);
    }
  }

  // Everything a confirmed (grace period elapsed, or delay=0) "unavailable" produces:
  // excludeAll ("monitored" off) means silent everywhere, full stop. Short of that, the
  // per-device trigger still always fires (opt-in - only noisy if the user builds a Flow
  // around this specific device); the summary/Timeline/log/count are the automatic,
  // passive outputs a chronically flaky device would otherwise spam repeatedly, so those
  // additionally respect the narrower "Ignore unavailable" per-device toggle too.
  // `silent` skips the trigger/log/timeline/summary entirely - used when priming at
  // startup confirms a device that was already down before the grace period even
  // started, so app restarts don't re-notify for an already-known, ongoing problem.
  _confirmUnavailable(device, silent) {
    this._confirmedUnavailable.add(device.id);

    if (!(device.id in this.problemSince.unavailable)) {
      // Priming an already-down device at startup: lastSeenAt is the last time it was
      // known good, a better "since" than the moment we merely noticed it on restart.
      this.problemSince.unavailable[device.id] = (silent && device.lastSeenAt)
        ? new Date(device.lastSeenAt).getTime()
        : Date.now();
      this._persistProblemSince();
    }

    if (!silent) {
      const zoneName = device.zone ? (this._zoneMap[device.zone] || '') : '';

      if (this._isMonitored(device.id)) {
        this._triggerUnavailable
          ?.trigger({ device: device.name || '', zone: zoneName || '' }, { deviceId: device.id })
          .catch((err) => this.error('Trigger device_unavailable fehlgeschlagen:', err));
      }

      if (!this._isExcludedFromUnavailable(device.id)) {
        this._recordEvent('unavailable', { device: device.name, zone: zoneName, detail: device.lastSeenAt || null });
        this._queueUnavailableSummary(device.name || '');
      }
    }

    this._updateWatchdogDevice({ unavailableCount: this._countUnavailable() })
      .catch((err) => this.error('Watchdog-Gerät-Update fehlgeschlagen:', err));
  }

  _countUnavailable() {
    let count = 0;
    for (const deviceId of this._confirmedUnavailable) {
      if (!this._isExcludedFromUnavailable(deviceId)) count += 1;
    }
    return count;
  }

  // Settings UI's own "unavailable" stat/badge (used by getWidgetSummary too, indirectly,
  // via the same _confirmedUnavailable/_isExcludedFromUnavailable) - grace-period-confirmed
  // and exclusion-filtered, same as the count on the virtual Watchdog device, so the
  // Settings page can show an accurate "unavailable" count independent of the notReporting
  // scan threshold instead of only surfacing it when a device happens to be both.
  getUnavailableStatus() {
    const ids = Array.from(this._confirmedUnavailable).filter((id) => !this._isExcludedFromUnavailable(id));
    return { count: ids.length, ids };
  }

  _persistProblemSince() {
    this.homey.settings.set(SETTINGS_KEY_PROBLEM_SINCE, this.problemSince);
  }

  // Switched off by hand, or its connection is switched off - see scanner.unmonitoredReason.
  _isUnmonitored(deviceId, rule) {
    return !!scanner.unmonitoredReason(rule, this._deviceConnections.get(deviceId), this.config);
  }

  // Not monitored at all or an active seasonal pause - the conditions that
  // should silence a device absolutely everywhere, including its own opt-in per-device
  // trigger/condition. Used on its own (not via _isExcludedFromUnavailable) wherever
  // explicit per-device Flow usage should still work under the narrower "Ignore
  // unavailable" toggle.
  _isMonitored(deviceId) {
    const { rule } = scanner.findRuleIndexed({ id: deviceId }, this._ruleIndex);
    return !this._isUnmonitored(deviceId, rule) && !scanner.isRulePaused(rule, this._timeZone()) && !this.isGloballyPaused();
  }

  // A device with monitoring off entirely (by hand or by connection) or currently paused should stay
  // silent everywhere, not just for battery/reporting - not supposed to trip the
  // watchdog's "unavailable" count either. excludeFromUnavailable is the narrower opt-in
  // for "keep monitoring battery/reporting, just not unavailable" - used for the
  // passive/aggregate outputs (count, log, summary, widget), not for explicit per-device
  // Flow usage (see _isMonitored).
  _isExcludedFromUnavailable(deviceId) {
    const { rule } = scanner.findRuleIndexed({ id: deviceId }, this._ruleIndex);
    return this._isUnmonitored(deviceId, rule) || !!rule?.excludeFromUnavailable || scanner.isRulePaused(rule, this._timeZone())
      || this.isGloballyPaused();
  }

  // Counterpart to _isExcludedFromUnavailable for the "Ignore not reporting" toggle: for
  // devices that only report when something is wrong (event-only), so staying quiet is
  // normal. Same semantics as "Ignore unavailable" - the device stays in lastScan.notReporting,
  // so its own per-device Flow trigger and condition keep working; only the passive/aggregate
  // outputs (summary triggers, timeline, log, the virtual device's count/alarm, the
  // "any device" condition and the widget) leave it out. excludeAll/paused devices never
  // reach the not-reporting list in the first place (the scanner skips them).
  _isExcludedFromNotReporting(deviceId) {
    const { rule } = scanner.findRuleIndexed({ id: deviceId }, this._ruleIndex);
    return !!rule?.excludeFromNotReporting;
  }

  // lastScan.notReporting minus the devices with "Ignore not reporting" set - the list every
  // aggregate output counts from.
  _countedNotReportingIds() {
    return (this.lastScan?.notReporting || []).filter((id) => !this._isExcludedFromNotReporting(id));
  }

  // Devices with an active watched alarm at the last scan ("Watch alarms", opt-in per device
  // via rule.alarmCapabilities). Paused/unmonitored devices never get here - the scanner
  // skips them. Filtered against the current rule too, so unticking an alarm (or the whole
  // device) takes effect right away instead of only on the next scan - newly ticked alarms
  // do need a scan, since the scan is what reads the capability values.
  _alarmIds() {
    if (!this.config.alarmWatchEnabled) return [];
    const ids = this.lastScan?.alarm || [];
    if (!ids.length) return [];
    const scanById = new Map((this.lastScan.all || []).map((d) => [d.id, d]));
    return ids.filter((id) => {
      const { rule } = scanner.findRuleIndexed({ id }, this._ruleIndex);
      const watched = (rule && rule.alarmCapabilities) || [];
      const active = scanById.get(id)?.alarms || [];
      return active.some((a) => watched.includes(a.id));
    });
  }

  async _syncWatchdogAlarmCapability() {
    let devices;
    try {
      devices = this.homey.drivers.getDriver('watchdog').getDevices();
    } catch (err) {
      return;
    }
    await Promise.all(devices.map((device) => device.syncAlarmCapability(!!this.config.alarmWatchEnabled)))
      .catch((err) => this.error('Alarm-Capability am Watchdog-Gerät nicht angepasst:', err));
  }

  // Pushes counts to the virtual "Watchdog status" device (drivers/watchdog), if the
  // user has paired one - so they show up in Homey Insights/dashboards and are usable
  // in Flows without our own cards. A no-op (not an error) if none has been added yet.
  async _updateWatchdogDevice(counts) {
    let devices;
    try {
      devices = this.homey.drivers.getDriver('watchdog').getDevices();
    } catch (err) {
      return; // driver not ready yet (e.g. called during very early onInit)
    }

    // The total and the latest problem device are derived from the app's own state (never from the
    // partial `counts` of this call), so every update, whichever category triggered it, keeps them in step.
    const withTotal = {
      ...counts,
      problemCount: this._countProblemDevices(),
      latestProblemName: this._latestProblemDeviceName(),
    };
    await Promise.all(devices.map((device) => device.updateCounts(withTotal)))
      .catch((err) => this.error('Watchdog-Gerät-Update fehlgeschlagen:', err));
  }

  // "Devices with a problem" on the virtual device: every device ONCE, however many categories it
  // is in (a device that is both unreachable and not reporting is one broken device, not two).
  // Same inputs as the three counts next to it (last scan's not-reporting list, confirmed
  // unavailable, delay-confirmed low battery, paused/excluded devices left out), and the same
  // three switches as the combined alarm decide which kinds of problem count.
  _countProblemDevices() {
    return this._problemDevices().size;
  }

  // The devices behind that total: id -> when its problem started (ms; the earliest of the
  // problems that count). A problem without a "since" record yet was found just now.
  _problemDevices() {
    const problems = new Map();
    const add = (id, category) => {
      const at = this.problemSince?.[category]?.[id];
      const since = typeof at === 'number' ? at : Date.now();
      problems.set(id, problems.has(id) ? Math.min(problems.get(id), since) : since);
    };
    if (this.config.alarmIncludesNotReporting !== false) {
      this._countedNotReportingIds().forEach((id) => add(id, 'notReporting'));
    }
    if (this.config.alarmIncludesUnavailable !== false) {
      for (const id of this._confirmedUnavailable) {
        if (!this._isExcludedFromUnavailable(id)) add(id, 'unavailable');
      }
    }
    if (this.config.alarmIncludesLowBattery !== false) {
      (this.flagState?.lowBatteryConfirmed || []).filter((id) => this._isMonitored(id)).forEach((id) => add(id, 'lowBattery'));
    }
    if (this.config.alarmIncludesAlarm !== false) {
      this._alarmIds().forEach((id) => add(id, 'alarm'));
    }
    return problems;
  }

  // Every device that has this kind of problem right now, however long already - for the
  // "Get devices with a problem" action. Same sources as the counts and the "any device" conditions.
  _currentProblemIds(kind) {
    const lists = {
      any: () => Array.from(this._problemDevices().keys()),
      unavailable: () => this.getUnavailableStatus().ids,
      notReporting: () => this._countedNotReportingIds(),
      lowBattery: () => this.lastScan?.lowBattery || [],
      alarm: () => this._alarmIds(),
    };
    if (!lists[kind]) throw new Error(`Unknown problem: ${kind}`);
    // The scan lists are as old as the last scan - a device paused or switched off since then is out.
    return lists[kind]().filter((id) => this._isMonitored(id));
  }

  // All names, not shortened like formatNameList: here the complete list is what was asked for.
  _allNames(ids) {
    const scanned = new Map((this.lastScan?.all || []).map((d) => [d.id, d.name]));
    return ids
      .map((id) => this._deviceNames.get(id) || scanned.get(id) || id)
      .sort((a, b) => a.localeCompare(b))
      .join(', ') || '-';
  }

  // "Latest problem device" on the virtual device: of the devices counted in the total, the one whose
  // problem started most recently (ties: alphabetical). null = nothing is wrong right now.
  // undefined = there are problems but no name is known yet (right after an app start, before the
  // first scan/priming), so the virtual device keeps the value it already has instead of showing an id.
  _latestProblemDeviceName() {
    const problems = this._problemDevices();
    if (problems.size === 0) return null;

    let latest = null;
    for (const [id, since] of problems) {
      const name = this._deviceNames.get(id);
      if (!name) continue;
      if (!latest || since > latest.since || (since === latest.since && name.localeCompare(latest.name) < 0)) {
        latest = { name, since };
      }
    }
    return latest ? latest.name : undefined;
  }

  // Bundles devices that go unavailable within a few seconds of each other (e.g. a
  // mesh network hiccup) into a single summary trigger + timeline entry, instead of
  // firing/notifying once per device.
  _queueUnavailableSummary(name) {
    this._unavailableBatch.add(name);
    if (this._unavailableBatchTimer) return;

    this._unavailableBatchTimer = this.homey.setTimeout(() => {
      const names = Array.from(this._unavailableBatch);
      this._unavailableBatch.clear();
      this._unavailableBatchTimer = null;

      const devicesList = formatNameList(names, this.homey);

      this._triggerUnavailableSummary
        ?.trigger({
          count: names.length,
          devices: devicesList,
          // Everything unavailable at this moment, not just what this batch added.
          all_devices: this._allNames(this._currentProblemIds('unavailable')),
        })
        .catch((err) => this.error('Trigger devices_unavailable_summary fehlgeschlagen:', err));

      this._notifyTimeline(this.homey.__('backend.timelineUnavailable', { count: names.length, devices: devicesList }), 'unavailable');
    }, 3000);
  }

  // Recovery counterpart to _queueUnavailableSummary above - same 3s bundling window, so
  // devices that come back within a few seconds of each other (e.g. a mesh network
  // reconnecting all at once) fire one summary trigger instead of one per device.
  // durationMs (how long the device was down, null if we didn't witness it going down) only
  // ends up in the Timeline text - the Flow token stays plain names.
  _queueAvailableAgainSummary(name, durationMs = null) {
    this._availableAgainBatch.set(name, durationMs);
    if (this._availableAgainBatchTimer) return;

    this._availableAgainBatchTimer = this.homey.setTimeout(() => {
      const batch = Array.from(this._availableAgainBatch.entries());
      this._availableAgainBatch.clear();
      this._availableAgainBatchTimer = null;

      const names = batch.map(([deviceName]) => deviceName);
      const devicesList = formatNameList(names, this.homey);
      const timelineList = formatNameList(batch.map(([deviceName, ms]) => (ms === null
        ? deviceName
        : this.homey.__('backend.afterDuration', { device: deviceName, duration: formatDuration(ms) }))), this.homey);

      this._triggerAvailableAgainSummary
        ?.trigger({ count: names.length, devices: devicesList })
        .catch((err) => this.error('Trigger devices_available_again_summary fehlgeschlagen:', err));

      this._notifyTimeline(this.homey.__('backend.timelineAvailableAgain', { count: names.length, devices: timelineList }), 'unavailable');
    }, 3000);
  }

  // ---------------------------------------------------------------------
  // "Value hasn't changed for N minutes" trigger (value_unchanged). One watcher per distinct
  // (device, value, duration) that a Flow uses. A watcher never polls: it sleeps until "last
  // changed + duration", only then looks at the device once, and a realtime change restarts the
  // window. Nothing is recorded - the "last changed" time is the one Homey already keeps per value.
  // ---------------------------------------------------------------------

  _language() {
    try {
      return this.homey.i18n.getLanguage() || 'en';
    } catch (err) {
      return 'en';
    }
  }

  async _capabilityAutocomplete(query, args) {
    const deviceId = args && args.device && args.device.id;
    if (!deviceId) return [];
    await this._ensureApi();
    const device = await this.api.devices.getDevice({ id: deviceId, $cache: false });
    return watch.capabilityChoices(device, query, this._language());
  }

  async _syncValueWatchers() {
    const desired = watch.desiredWatches(await this._triggerValueUnchanged.getArgumentValues());

    for (const [key, watcher] of this._valueWatchers) {
      if (desired.has(key)) continue;
      this._clearValueWatcherTimer(watcher);
      this._valueWatchers.delete(key);
      this.log(`Wert-Überwachung beendet: ${watcher.deviceId} / ${watcher.capabilityId} / ${Math.round(watcher.durationMs / 60000)} min`);
    }
    for (const [key, spec] of desired) {
      if (this._valueWatchers.has(key)) continue;
      const watcher = {
        key, ...spec, timer: null, lastChangedMs: null,
      };
      this._valueWatchers.set(key, watcher);
      this.log(`Wert-Überwachung gestartet: ${spec.deviceId} / ${spec.capabilityId} / ${Math.round(spec.durationMs / 60000)} min`);
      await this._checkValueWatcher(watcher);
    }

    // Forget the "already announced" marks of watches no Flow uses any more.
    let pruned = false;
    for (const key of Object.keys(this._valueWatchFired)) {
      if (desired.has(key)) continue;
      delete this._valueWatchFired[key];
      pruned = true;
    }
    if (pruned) this.homey.settings.set(SETTINGS_KEY_VALUE_WATCH_FIRED, this._valueWatchFired);
  }

  _clearValueWatcherTimer(watcher) {
    if (!watcher.timer) return;
    this.homey.clearTimeout(watcher.timer);
    watcher.timer = null;
  }

  _scheduleValueWatcher(watcher, delayMs) {
    this._clearValueWatcherTimer(watcher);
    watcher.timer = this.homey.setTimeout(() => {
      watcher.timer = null;
      this._checkValueWatcher(watcher).catch((err) => this.error('Wert-Überwachung fehlgeschlagen:', err));
    }, Math.max(0, Math.min(delayMs, MAX_TIMEOUT_MS)));
  }

  async _checkValueWatcher(watcher) {
    if (this._valueWatchers.get(watcher.key) !== watcher) return; // its Flow was removed meanwhile

    let device;
    try {
      await this._ensureApi();
      // $cache: false - essential. Once realtime-connected, getDevice() returns homey-api's
      // in-memory copy, whose capability timestamps are only refreshed by the periodic scan
      // (found live: "last changed" up to a whole scan interval old). With a 15 minute window
      // and a 60 minute scan that announced "frozen" for values that were changing all the time.
      device = await this.api.devices.getDevice({ id: watcher.deviceId, $cache: false });
    } catch (err) {
      this.log(`Wert-Überwachung: Gerät ${watcher.deviceId} nicht lesbar (${err.message})`);
      this._scheduleValueWatcher(watcher, VALUE_WATCH_RETRY_MS);
      return;
    }

    const lastChangedMs = watch.capabilityLastUpdatedMs(device, watcher.capabilityId);
    if (lastChangedMs === null) {
      this._scheduleValueWatcher(watcher, VALUE_WATCH_RETRY_MS);
      return;
    }
    watcher.lastChangedMs = lastChangedMs;

    const dueIn = lastChangedMs + watcher.durationMs - Date.now();
    if (dueIn > 0) {
      this._scheduleValueWatcher(watcher, dueIn); // still inside the window
      return;
    }

    // Unchanged for the whole duration.
    const recheckIn = Math.max(watcher.durationMs, VALUE_WATCH_MIN_RECHECK_MS);
    if (this._valueWatchFired[watcher.key] === lastChangedMs) {
      this._scheduleValueWatcher(watcher, recheckIn); // this freeze was announced already
      return;
    }
    if (!this._isMonitored(watcher.deviceId)) {
      this._scheduleValueWatcher(watcher, VALUE_WATCH_PAUSED_RETRY_MS); // paused/excluded: silent, look again soon
      return;
    }

    const capability = device.capabilitiesObj[watcher.capabilityId];
    const zoneName = device.zone ? (this._zoneMap[device.zone] || '') : '';
    // Logged on purpose: a diagnostic report is the only thing a user can send back, and it
    // should show exactly which value the trigger judged as frozen, and since when.
    this.log(`Wert-Überwachung löst aus: ${device.name || watcher.deviceId} / ${watcher.capabilityId} = ${watch.formatCapabilityValue(capability)}, `
      + `unverändert seit ${formatWallClock(lastChangedMs, this._timeZone())} (${formatDuration(Date.now() - lastChangedMs)}), Fenster ${Math.round(watcher.durationMs / 60000)} min`);
    try {
      await this._triggerValueUnchanged.trigger({
        device: device.name || '',
        zone: zoneName,
        capability: watch.capabilityTitle(capability, watcher.capabilityId, this._language()),
        value: watch.formatCapabilityValue(capability),
        unchanged_for: formatDuration(Date.now() - lastChangedMs),
        last_changed: formatWallClock(lastChangedMs, this._timeZone()),
      }, { deviceId: watcher.deviceId, capabilityId: watcher.capabilityId, durationMs: watcher.durationMs });
      this._valueWatchFired[watcher.key] = lastChangedMs;
      this.homey.settings.set(SETTINGS_KEY_VALUE_WATCH_FIRED, this._valueWatchFired);
    } catch (err) {
      this.error('Trigger value_unchanged fehlgeschlagen:', err);
    }
    this._scheduleValueWatcher(watcher, recheckIn);
  }

  // A realtime update: if a watched value changed, the freeze (if any) is over - start the window again.
  // Only a *newer* timestamp counts: the event's copy of the device can lag behind (see the
  // $cache note in _checkValueWatcher) and must never pull the deadline forward.
  _onWatchedDeviceUpdate(device) {
    if (!this._valueWatchers.size) return;
    for (const watcher of this._valueWatchers.values()) {
      if (watcher.deviceId !== device.id) continue;
      const lastChangedMs = watch.capabilityLastUpdatedMs(device, watcher.capabilityId);
      if (lastChangedMs === null || lastChangedMs <= (watcher.lastChangedMs || 0)) continue;
      watcher.lastChangedMs = lastChangedMs;
      this._scheduleValueWatcher(watcher, lastChangedMs + watcher.durationMs - Date.now());
    }
  }

  // ---------------------------------------------------------------------
  // Interval scheduling
  // ---------------------------------------------------------------------

  _scheduleInterval({ runImmediately = false } = {}) {
    if (this._intervalTimer) {
      this.homey.clearInterval(this._intervalTimer);
      this._intervalTimer = null;
    }
    if (this._startupGraceTimer) {
      this.homey.clearTimeout(this._startupGraceTimer);
      this._startupGraceTimer = null;
    }

    if (!this._effectiveScanInterval()) return;

    const startInterval = () => {
      const ms = Math.min(this.config.scanIntervalMinutes * 60 * 1000, MAX_TIMEOUT_MS);
      this._intervalTimer = this.homey.setInterval(() => {
        this.runScan('interval').catch((err) => this.error('Intervall-Scan fehlgeschlagen:', err));
      }, ms);
    };

    // Startup transient guard: right after the app itself starts (Homey boot/restart, app
    // update), HomeyAPI's device cache may not be fully settled yet - scanning immediately
    // can produce a burst of spurious "not reporting" flags that clear up a few minutes
    // later on their own (see forum report). Only delays this very first scan and the
    // recurring interval's own start - manual scans are unaffected.
    const graceMs = runImmediately ? this.config.startupGraceMinutes * 60 * 1000 : 0;
    if (graceMs > 0) {
      // The recurring interval itself must wait for the grace delay too, not just this one
      // extra scan - started as a plain setInterval right away, its own first tick would
      // otherwise fire (and race past the grace delay) after just scanIntervalMinutes,
      // silently defeating the setting whenever that's shorter than startupGraceMinutes
      // (confirmed live - forum report, Sep 2026: 15min grace configured, but the interval's
      // own ~3min tick ran first after a Homey restart).
      this._startupGraceTimer = this.homey.setTimeout(() => {
        this._startupGraceTimer = null;
        this.runScan('interval').catch((err) => this.error('Initial-Scan fehlgeschlagen:', err));
        startInterval();
      }, graceMs);
    } else {
      startInterval();
      if (runImmediately) {
        this.runScan('interval').catch((err) => this.error('Initial-Scan fehlgeschlagen:', err));
      }
    }
  }

  // Minutes between automatic scans, 0 = switched off.
  _effectiveScanInterval() {
    return this.config.scanIntervalEnabled && this.config.scanIntervalMinutes > 0 ? this.config.scanIntervalMinutes : 0;
  }

  isInStartupGrace() {
    return !!this._startupGraceTimer;
  }

  // The Homey's own time zone (IANA name), or undefined to fall back to the process's zone. The
  // app process runs in UTC (confirmed on a Homey Pro), so a wall-clock time the user entered
  // ("paused until 14:30") must be resolved against this zone, never the process's.
  _timeZone() {
    try {
      const zone = this.homey.clock.getTimezone();
      // eslint-disable-next-line no-new
      new Intl.DateTimeFormat('en-GB', { timeZone: zone });
      return zone || undefined;
    } catch (err) {
      return undefined;
    }
  }

  // ---------------------------------------------------------------------
  // Global pause ("Pause Watchdog" Flow actions): every device behaves like a paused one -
  // no scan results, no triggers/log/timeline, counters at 0 - until the time is up or
  // "Resume Watchdog" runs. Realtime updates are still recorded, so the reporting
  // statistics behind the Recommendations tab keep their history.
  // ---------------------------------------------------------------------

  isGloballyPaused() {
    const until = this.config.globalPausedUntilMs;
    return typeof until === 'number' && Date.now() < until;
  }

  async pauseGlobalUntil(untilMs) {
    if (!(Number.isFinite(untilMs) && untilMs > Date.now() && untilMs - Date.now() <= MAX_GLOBAL_PAUSE_MS)) {
      throw new Error(this.homey.__('backend.invalidPause'));
    }
    await this._setGlobalPause(untilMs);
  }

  async pauseGlobalFor(amount, unit) {
    const count = Number(amount);
    if (!(Number.isFinite(count) && count > 0)) throw new Error(this.homey.__('backend.invalidPause'));
    await this.pauseGlobalUntil(Date.now() + count * (unit === 'hours' ? 3600 * 1000 : 60 * 1000));
  }

  // "Until 2026-11-05T06:00" (the picker in the Devices tab): a wall-clock date and time on the
  // Homey's own clock. A bare date means through the end of that day, like a device pause.
  async pauseGlobalUntilDateTime(dateTime) {
    const normalized = rulesLib.isoDateOrNull(dateTime);
    if (!normalized) throw new Error(this.homey.__('backend.invalidPause'));
    const ms = normalized.includes('T')
      ? wallClockToMs(normalized, this._timeZone())
      : wallClockToMs(`${normalized}T23:59`, this._timeZone()) + 59999;
    if (Number.isNaN(ms)) throw new Error(this.homey.__('backend.invalidPause'));
    await this.pauseGlobalUntil(ms);
  }

  // "Until 06:00" = the next time that clock reading comes round on the Homey's own clock.
  async pauseGlobalUntilTime(time) {
    const ms = msUntilNextTimeOfDay(time, new Date(Date.now()), this._timeZone());
    if (ms === null) throw new Error(this.homey.__('backend.invalidPause'));
    await this.pauseGlobalUntil(Date.now() + ms);
  }

  async resumeGlobal() {
    if (this.config.globalPausedUntilMs == null) return;
    await this._setGlobalPause(null);
  }

  async _setGlobalPause(untilMs) {
    this.config = { ...this.config, globalPausedUntilMs: untilMs };
    this.homey.settings.set(SETTINGS_KEY_CONFIG, this.config);
    this._scheduleGlobalPauseEnd();
    await this._refreshAfterGlobalPauseChange();
  }

  // The unavailable count changes without any scan being involved; one scan afterwards
  // makes everything else (widget, not-reporting / low-battery counts) follow right away.
  async _refreshAfterGlobalPauseChange() {
    await this._updateWatchdogDevice({ unavailableCount: this._countUnavailable() });
    await this.runScan('pause').catch((err) => this.error('Scan nach Pause-Wechsel fehlgeschlagen:', err));
  }

  _scheduleGlobalPauseEnd() {
    if (this._globalPauseTimer) {
      this.homey.clearTimeout(this._globalPauseTimer);
      this._globalPauseTimer = null;
    }
    const until = this.config.globalPausedUntilMs;
    if (typeof until !== 'number') return;

    const remaining = until - Date.now();
    if (remaining <= 0) {
      // Ran out while the app wasn't running - just tidy up, the next scan sorts the rest.
      this.config = { ...this.config, globalPausedUntilMs: null };
      this.homey.settings.set(SETTINGS_KEY_CONFIG, this.config);
      return;
    }
    this._globalPauseTimer = this.homey.setTimeout(() => {
      this._globalPauseTimer = null;
      this._onGlobalPauseTimer().catch((err) => this.error('Ende der Pause fehlgeschlagen:', err));
    }, Math.min(remaining, MAX_TIMEOUT_MS));
  }

  async _onGlobalPauseTimer() {
    if (this.isGloballyPaused()) {
      this._scheduleGlobalPauseEnd(); // a pause longer than MAX_TIMEOUT_MS: not over yet
      return;
    }
    this.config = { ...this.config, globalPausedUntilMs: null };
    this.homey.settings.set(SETTINGS_KEY_CONFIG, this.config);
    await this._refreshAfterGlobalPauseChange();
  }

  // ---------------------------------------------------------------------
  // Config / rules (used by api.js)
  // ---------------------------------------------------------------------

  getConfig() {
    return { config: this.config, rules: this.rules };
  }

  // Comparable "did anything actually change" key for a persisted scan snapshot -
  // deliberately excludes generatedAt/source, which differ on every single scan
  // regardless of whether the actual results did.
  _scanSignature(scan) {
    if (!scan) return null;
    return JSON.stringify({
      all: scan.all, notReporting: scan.notReporting, lowBattery: scan.lowBattery, alarm: scan.alarm,
    });
  }

  // Resets global config and all per-device rules back to defaults - e.g. to get back
  // to a clean slate while testing. Deliberately leaves the log/last-scan history alone,
  // those have their own dedicated "clear" controls with different semantics.
  async resetSettings() {
    this.config = { ...this.config, globalPausedUntilMs: null };
    this._scheduleGlobalPauseEnd();
    return this.saveConfig({ config: { ...DEFAULT_CONFIG }, rules: [] });
  }

  // Per-device rules (matchType 'id') never get removed on their own when the device
  // itself is deleted from Homey - cleanupDeviceRule only fires on an active edit in the
  // Settings UI, never on removal. Over years of device churn that silently accumulates
  // dead entries (pointing at a device id that no longer exists) that just sit there
  // forever taking up space. 'name'/'pattern' rules aren't tied to a specific device id,
  // so they're never considered stale by this. Shared by getStaleRules (read-only preview)
  // and pruneStaleRules (actually removes them), so the two can never disagree about what
  // counts as stale.
  async _findStaleRules() {
    await this._ensureApi();
    const devices = await this.api.devices.getDevices({ $cache: false });
    const liveIds = new Set(Object.keys(devices));
    return this.rules.filter((rule) => rule.matchType === 'id' && !liveIds.has(rule.matchValue));
  }

  // Read-only preview for the Settings UI - lets "Clean up stale rules" show exactly which
  // devices it would affect before the user actually clicks it, instead of it being a
  // surprise. label falls back to the raw device id when empty (older rules, or ones
  // created without a device name at hand, don't always have one set).
  async getStaleRules() {
    const stale = await this._findStaleRules();
    return stale.map((rule) => ({ id: rule.id, label: rule.label || rule.matchValue }));
  }

  async pruneStaleRules() {
    const stale = await this._findStaleRules();

    if (stale.length > 0) {
      const staleIds = new Set(stale.map((rule) => rule.id));
      this._setRules(this.rules.filter((rule) => !staleIds.has(rule.id)));
      this.homey.settings.set(SETTINGS_KEY_RULES, this.rules);
    }

    return { removedCount: stale.length };
  }

  // Keeps this.rules and its lookup index (see lib/scanner.js buildRuleIndex) in lockstep -
  // the index is only ever valid for the exact array it was built from, so every write to
  // this.rules must go through here rather than assigning the field directly.
  _setRules(rules) {
    this.rules = rules;
    this._ruleIndex = scanner.buildRuleIndex(rules);
  }

  // `rules` replaces the whole list, `rulePatch` only applies the caller's own changes (see
  // lib/rules.js#applyRulePatch) - the Settings page uses the latter.
  async saveConfig({ config, rules, rulePatch } = {}) {
    const alarmWatchBefore = !!this.config.alarmWatchEnabled;
    const intervalBefore = this._effectiveScanInterval();
    const connectionsBefore = String(this.config.ignoredConnections || []);
    if (config && typeof config === 'object') {
      this.config = {
        ...DEFAULT_CONFIG,
        ...config,
        notReportingThresholdHours: positiveNumberOrDefault(
          config.notReportingThresholdHours, DEFAULT_CONFIG.notReportingThresholdHours,
        ),
        batteryThresholdPercent: rulesLib.percentOrNull(config.batteryThresholdPercent) ?? DEFAULT_CONFIG.batteryThresholdPercent,
        scanIntervalMinutes: positiveNumberOrDefault(config.scanIntervalMinutes, DEFAULT_CONFIG.scanIntervalMinutes),
        unavailableDelaySeconds: nonNegativeNumberOrDefault(
          config.unavailableDelaySeconds, DEFAULT_CONFIG.unavailableDelaySeconds,
        ),
        lowBatteryDelaySeconds: nonNegativeNumberOrDefault(
          config.lowBatteryDelaySeconds, DEFAULT_CONFIG.lowBatteryDelaySeconds,
        ),
        startupGraceMinutes: nonNegativeNumberOrDefault(
          config.startupGraceMinutes, DEFAULT_CONFIG.startupGraceMinutes,
        ),
        recommendationSafetyFactor: safetyFactorOrDefault(
          config.recommendationSafetyFactor, DEFAULT_CONFIG.recommendationSafetyFactor,
        ),
        recommendationBasis: basisOrDefault(
          config.recommendationBasis, DEFAULT_CONFIG.recommendationBasis,
        ),
        // Left out = unchanged, so a caller that doesn't know the setting can't reset it.
        ignoredConnections: config.ignoredConnections === undefined
          ? (this.config.ignoredConnections || [])
          : scanner.CONNECTIONS.filter((c) => Array.isArray(config.ignoredConnections) && config.ignoredConnections.includes(c)),
        // Only the pause/resume actions change this, never a Settings save.
        globalPausedUntilMs: this.config.globalPausedUntilMs ?? null,
      };
      this.homey.settings.set(SETTINGS_KEY_CONFIG, this.config);
    }

    let newRules = null;
    if (Array.isArray(rules)) newRules = rules;
    else if (rulePatch && typeof rulePatch === 'object') newRules = rulesLib.applyRulePatch(this.rules, rulePatch);
    if (newRules) {
      this._setRules(newRules.map(rulesLib.sanitizeRule));
      this.homey.settings.set(SETTINGS_KEY_RULES, this.rules);
    }

    if (newRules || String(this.config.ignoredConnections || []) !== connectionsBefore) {
      // A rule change can flip a device's exclusion status (pause, "Ignore unavailable",
      // monitoring toggle) without its actual availability changing at all - e.g. pausing
      // a device that's genuinely, still offline. _confirmedUnavailable itself is only
      // ever added to/removed from on a real availability edge (_handleDeviceUpdate), so
      // without this, the virtual device's pushed counter/alarm can stay stuck showing a
      // now-excluded device as unavailable indefinitely - not even a full rescan corrects
      // it, since a scan's own _handleDeviceUpdate pass has the same edge-only condition
      // (confirmed live: forum + live report, Aug 2026). getUnavailableStatus() itself was
      // never affected by this - it always filters _isExcludedFromUnavailable fresh - only
      // this pushed capability value on the virtual device could go stale.
      // Same for "Ignore not reporting" and unticked "Watch alarms" entries: those counts are
      // filtered from the last scan's lists, so they follow the toggle right away.
      await this._updateWatchdogDevice({
        unavailableCount: this._countUnavailable(),
        notReportingCount: this._countedNotReportingIds().length,
        alarmCount: this._alarmIds().length,
      });
    }

    // "Watch alarms" switched on/off: the virtual device gains/loses its alarm counter, and
    // the counts that depend on it follow right away (no scan needed to hide them; turning
    // it on shows real values from the next scan).
    if (!!this.config.alarmWatchEnabled !== alarmWatchBefore) {
      await this._syncWatchdogAlarmCapability();
      await this._updateWatchdogDevice({ alarmCount: this._alarmIds().length });
    }

    // Only when the interval itself changed: restarting the timer on every save would push the
    // next automatic scan back each time (a pause Flow that runs more often than the interval
    // then stops automatic scans altogether). During the startup grace period the pending first
    // scan stays - it reads the interval when it starts.
    const intervalNow = this._effectiveScanInterval();
    if (intervalNow !== intervalBefore && !(intervalNow > 0 && this.isInStartupGrace())) {
      this._scheduleInterval({ runImmediately: false });
    }

    return this.getConfig();
  }

  // Backs the "Pause device until date" Flow action - same effect as setting "Paused
  // until" under a device's Details, just reachable from a Flow. Routes through
  // saveConfig so it gets the exact same whitelist/validation/persistence as a Settings
  // UI save, instead of mutating this.rules directly.
  //
  // rescanNow (opt-in, only meaningful when pausing, not clearing a pause - see the
  // pause_device*/resume_device run listeners): saveConfig alone never re-evaluates
  // anything, so a device that's currently flagged stays reflected in the counts/virtual
  // device alarm/widget until the next scheduled or manual scan - forum feedback wanted a
  // way to force that catch-up immediately instead of waiting. Reuses the exact same
  // runScan() the "Run device scan now" action/button already use, rather than
  // hand-rolling a narrower per-device reconcile - simpler and already battle-tested for
  // this multi-device install.
  async pauseDevice(deviceId, pausedUntil, { rescanNow = false } = {}) {
    await this._ensureApi();
    const device = await this.api.devices.getDevice({ id: deviceId });
    if (!device) throw new Error(this.homey.__('backend.deviceNotFound'));

    // Read the date here, not only in saveConfig's sanitizer: a date that can't be read must
    // leave the pause as it is. It used to be sanitized to "no pause", which silently cleared an
    // existing pause - and a token like "2026/11/20 02:00" (a "Format date" card with slashes)
    // paused nothing at all, with no sign of it anywhere (forum report). Empty = clear, as before.
    const raw = pausedUntil === undefined || pausedUntil === null ? '' : String(pausedUntil).trim();
    const until = raw === '' ? null : rulesLib.isoDateOrNull(raw);
    if (raw !== '' && until === null) {
      this.log(`Pause für ${device.name}: Datum "${raw}" nicht lesbar - nichts geändert (erwartet JJJJ-MM-TT oder JJJJ-MM-TT HH:mm)`);
      return;
    }

    const { rule } = scanner.findRuleIndexed({ id: deviceId }, this._ruleIndex);
    // Clearing a pause (nothing to set) on a device with no existing rule at all has
    // nothing to do - skip creating a rule that would only ever hold a null pause.
    if (!rule && !until) return;

    const rules = rule
      ? this.rules.map((r) => (r === rule ? { ...r, pausedUntil: until } : r))
      : [...this.rules, {
        matchType: 'id', matchValue: deviceId, label: device.name, pausedUntil: until,
      }];

    await this.saveConfig({ rules });
    // Logged on purpose: a diagnostic report is all a user can send back when a Flow "didn't pause".
    this.log(until
      ? `Pause gesetzt: ${device.name} bis ${rulesLib.isIndefinitePause(until) ? 'zur Fortsetzung' : until}`
      : `Pause aufgehoben: ${device.name}`);

    if (rescanNow) await this.runScan('flow');
  }

  // ---------------------------------------------------------------------
  // Devices / status (used by api.js)
  // ---------------------------------------------------------------------

  // Creates the API and finishes whatever part of the start did not work before. The steps are
  // tracked separately: right after a Homey boot the device list or the realtime connection can
  // fail although the API itself exists - without a retry, devices that were already offline
  // would never be counted and no live update would arrive until the next app restart. The
  // realtime connection is retried by _checkRealtimeConnection, not on every call.
  async _ensureApi() {
    if (this.api && !this._needsPriming) return this.api;
    if (!this._apiSetupPromise) {
      this._apiSetupPromise = this._setupApi().finally(() => {
        this._apiSetupPromise = null;
      });
    }
    await this._apiSetupPromise;
    return this.api;
  }

  async _setupApi() {
    const isNew = !this.api;
    if (isNew) {
      try {
        this.api = await HomeyAPI.createAppAPI({ homey: this.homey });
        this._apiInitError = null;
        this._needsPriming = true;
        this._needsListener = true;
      } catch (err) {
        this._apiInitError = err;
        this.error('HomeyAPI-Initialisierung fehlgeschlagen:', err);
        throw new Error(`HomeyAPI nicht verfügbar: ${err.message}`);
      }
    }
    if (this._needsPriming) {
      try {
        await this._primeAvailabilityMap();
        this._needsPriming = false;
      } catch (err) {
        this.error('Geräteliste beim Start nicht lesbar, neuer Versuch folgt:', err);
      }
    }
    if (isNew) {
      await this._connectRealtime()
        .catch((err) => this.error('Realtime-Verbindung beim Start fehlgeschlagen, neuer Versuch folgt:', err));
    }
  }

  async getRawDevices() {
    this._noteActivity('Geräteliste');
    await this._ensureApi();

    const devices = await this.api.devices.getDevices();
    const zones = await this.api.zones.getZones();
    const zoneMap = Object.fromEntries(Object.values(zones).map((z) => [z.id, z.name]));
    // Mirrors Homey's own zone-tree order (see lib/scanner.js), so the Settings UI
    // can group devices by zone in the same order they appear in the Homey app.
    const zoneOrderMap = scanner.buildZoneOrderMap(zones);
    // Resolve real app display names (e.g. "Z-Wave") for the "Verwaltet von" info line,
    // instead of showing the raw app id. Best-effort: if this fails (e.g. missing scope),
    // devices simply fall back to their raw ownerUri app id further down the chain.
    const appNameMap = await this._getAppNameMap(devices);

    // Current problem state, for the per-device "what to do" recommendation
    // (scanner.deviceRecommendation). Category priority matches the Settings badge:
    // unavailable > not reporting > low battery.
    const notReportingSet = new Set(this.lastScan ? this.lastScan.notReporting : []);
    const lowBatterySet = new Set(this.lastScan ? this.lastScan.lowBattery : []);
    const unavailableSet = new Set(
      Array.from(this._confirmedUnavailable).filter((id) => !this._isExcludedFromUnavailable(id)),
    );
    // Keyed by ownerUri + driverId, not just ownerUri: an app can expose multiple
    // drivers with unrelated failure domains (e.g. Shelly's LAN vs. BLE devices),
    // so lumping them together would overcount how many peers are actually down.
    const unavailableByOwner = {};
    for (const id of unavailableSet) {
      const device = devices[id];
      const owner = device && device.ownerUri;
      if (!owner) continue;
      const key = `${owner}::${device.driverId || ''}`;
      unavailableByOwner[key] = (unavailableByOwner[key] || 0) + 1;
    }

    return Object.values(devices)
      .filter((device) => !this._isOwnDevice(device))
      .map((device) => {
        const ownerAppId = device.ownerUri ? device.ownerUri.replace(/^homey:app:/, '') : null;
        const { rule } = scanner.findRuleIndexed({ id: device.id }, this._ruleIndex);
        const testCapability = this._findTestCapability(device);

        let category = null;
        if (unavailableSet.has(device.id)) category = 'unavailable';
        else if (notReportingSet.has(device.id)) category = 'notReporting';
        else if (lowBatterySet.has(device.id)) category = 'lowBattery';

        let recommendation = null;
        if (category) {
          const ownerUnavail = device.ownerUri
            ? (unavailableByOwner[`${device.ownerUri}::${device.driverId || ''}`] || 0)
            : 0;
          recommendation = scanner.deviceRecommendation(device, {
            category,
            thresholdHrs: (rule && rule.notReportingHours) || this.config.notReportingThresholdHours,
            testCapability,
            unavailablePeersSameApp: category === 'unavailable' ? Math.max(0, ownerUnavail - 1) : ownerUnavail,
          });
        }

        return {
          id: device.id,
          name: device.name,
          zone: device.zone ? (zoneMap[device.zone] || null) : null,
          zoneOrder: device.zone && zoneOrderMap[device.zone] !== undefined ? zoneOrderMap[device.zone] : Number.MAX_SAFE_INTEGER,
          class: device.class || null,
          connection: scanner.deviceConnection(device),
          available: device.available !== false,
          testCapability,
          hasBattery: BATTERY_CAPABILITIES.some((id) => (device.capabilities || []).includes(id)),
          // Raw battery capability timestamp, shown in the Settings UI's battery details
          // next to the "count battery toward reporting" toggle - independent of whether
          // that toggle is on, so the user can see it before deciding.
          batteryLastUpdated: (device.capabilitiesObj?.measure_battery?.lastUpdated
            || device.capabilitiesObj?.alarm_battery?.lastUpdated) || null,
          // Driver-declared, not computed by Homey - many apps never set this, so it's
          // frequently null even for a device that clearly has a battery. Raw array (one
          // entry per physical cell, e.g. ["AA","AA"]) - left unformatted for callers to
          // group/translate as needed. energyObj is the one that's actually reliably
          // populated (confirmed against real devices: every device with energy.batteries
          // set also has the identical value in energyObj.batteries, but not vice versa -
          // 41 of 66 battery devices on one real Homey had it ONLY in energyObj) - energy
          // is kept as a fallback in case some driver/API version reverses that.
          batteryTypes: this._batteryTypes(device),
          // Free-text per-device override (see saveConfig) for devices where Homey has
          // nothing at all - takes precedence over batteryTypes on the frontend.
          batteryTypeOverride: this._batteryTypeOverride(device.id),
          ownerUri: device.ownerUri || null,
          ownerAppName: ownerAppId ? (appNameMap[ownerAppId] || null) : null,
          driverId: device.driverId || null,
          lastSeenAt: device.lastSeenAt || null,
          // False for devices that can never carry a capability timestamp (only a
          // momentary `button` capability, e.g. virtual scene-trigger devices) - the
          // Settings UI shows a "no staleness check possible" note for these instead of
          // ever flagging them "not reporting". Same helper the scan itself uses.
          stalenessCheckable: scanner.canCheckStaleness(device),
          // The device's alarm_* capabilities the "Watch alarms" checkboxes can offer
          // (alarm_battery left out - the battery check already covers it).
          alarmCapabilities: (device.capabilities || [])
            .filter((cap) => /^alarm_/.test(cap) && cap.split('.')[0] !== 'alarm_battery')
            .map((cap) => ({ id: cap, title: scanner.alarmTitle(device.capabilitiesObj?.[cap], cap) })),
          // { key, params } short "what to do" hint, only for a currently-flagged device;
          // null otherwise. The Settings UI turns the key into localized copy.
          recommendation,
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  _batteryTypes(device) {
    return (device.energyObj && device.energyObj.batteries) || (device.energy && device.energy.batteries) || null;
  }

  _batteryTypeOverride(deviceId) {
    const { rule } = scanner.findRuleIndexed({ id: deviceId }, this._ruleIndex);
    return (rule && rule.batteryTypeOverride) || null;
  }

  // The list is kept for a while: it is the full record of every installed app, and app names
  // hardly ever change. A device of an app that is not in it yet (just installed) loads it again.
  async _getAppNameMap(devices) {
    const cached = this._appNames;
    if (cached && Date.now() - cached.loadedAt < APP_NAMES_TTL_MS) {
      const isKnown = (device) => {
        const appId = /^homey:app:(.+)$/.exec(device.ownerUri || '')?.[1];
        return !appId || cached.map[appId] !== undefined;
      };
      if (Object.values(devices).every(isKnown)) return cached.map;
    }
    try {
      const apps = await this.api.apps.getApps();
      const map = {};
      for (const [key, app] of Object.entries(apps || {})) {
        const name = typeof app.name === 'string' ? app.name : (app.name && (app.name.en || Object.values(app.name)[0]));
        if (name) {
          map[key] = name;
          if (app.id) map[app.id] = name;
        }
      }
      this._appNames = { map, loadedAt: Date.now() };
      return map;
    } catch (err) {
      this.error('Konnte App-Namen nicht laden:', err);
      return {};
    }
  }

  // Which (if any) TESTABLE_CAPABILITIES entry a device has - shared by the manual "Test"
  // button (getRawDevices/testDevice) and the scan-time auto-test pass (_runAutoTests).
  // Matches multi-instance capabilities too (e.g. a siren's "onoff.siren", not just a bare
  // "onoff") - the base id is what TESTABLE_CAPABILITIES lists, but the *full* id
  // (including the ".instance" suffix) is what actually has to be passed to
  // setCapabilityValue/capabilitiesObj, so that's what gets returned here.
  _findTestCapability(device) {
    const capabilities = device.capabilities || [];
    for (const base of TESTABLE_CAPABILITIES) {
      const match = capabilities.find((id) => id === base || id.startsWith(`${base}.`));
      if (match) return match;
    }
    return null;
  }

  // The actual reachability round-trip: re-sends a testable capability's own current value.
  // Throws (same errors testDevice already surfaced) if the device has nothing testable or
  // no current value to resend; otherwise awaits the round-trip and returns what was tested.
  async _performCapabilityTest(device) {
    const capabilityId = this._findTestCapability(device);
    if (!capabilityId) throw new Error(this.homey.__('backend.noTestableCapability'));

    const currentValue = device.capabilitiesObj?.[capabilityId]?.value;
    if (currentValue === undefined || currentValue === null) throw new Error(this.homey.__('backend.noCurrentValue'));

    await device.setCapabilityValue({ capabilityId, value: currentValue });
    return { capabilityId, value: currentValue };
  }

  async testDevice(deviceId) {
    await this._ensureApi();

    const device = await this.api.devices.getDevice({ id: deviceId });
    if (!device) throw new Error(this.homey.__('backend.deviceNotFound'));

    const zoneName = device.zone ? (this._zoneMap[device.zone] || '') : '';

    try {
      const { capabilityId, value } = await this._performCapabilityTest(device);

      this._recordEvent('testSuccess', { device: device.name, zone: zoneName });
      this._triggerTestSucceeded
        ?.trigger({ device: device.name || '', zone: zoneName || '' }, { deviceId: device.id })
        .catch((triggerErr) => this.error('Trigger device_test_succeeded fehlgeschlagen:', triggerErr));
      return { ok: true, capabilityId, value };
    } catch (err) {
      this._recordEvent('testFailure', { device: device.name, zone: zoneName, detail: err.message });
      this._triggerTestFailed
        ?.trigger({ device: device.name || '', zone: zoneName || '', error: err.message || '' }, { deviceId: device.id })
        .catch((triggerErr) => this.error('Trigger device_test_failed fehlgeschlagen:', triggerErr));
      throw err;
    }
  }

  // Raw per-capability snapshot for a single device (id/title/type/value/units/lastUpdated),
  // the same data Homey's own Developer Tools shows. Fetched on demand (not part of
  // getRawDevices, which is already sent for every device on every load) since this is
  // only ever needed for the one device whose "Capabilities" panel is actually expanded.
  async getDeviceCapabilities(deviceId) {
    await this._ensureApi();

    const device = await this.api.devices.getDevice({ id: deviceId });
    if (!device) throw new Error(this.homey.__('backend.deviceNotFound'));

    const capsObj = device.capabilitiesObj || {};
    return Object.keys(capsObj).sort().map((capId) => {
      const cap = capsObj[capId] || {};
      return {
        id: capId,
        title: cap.title || capId,
        type: cap.type || null,
        value: cap.value === undefined ? null : cap.value,
        units: cap.units || null,
        lastUpdated: cap.lastUpdated || null,
        // Lets the Settings UI mirror the same "does this capability even count toward
        // staleness" rule the scan itself uses (lib/scanner.js#canCheckStaleness) when
        // colouring each row - a write-only capability never carries a meaningful
        // lastUpdated, so it shouldn't be judged fresh/stale either.
        getable: cap.getable !== false,
      };
    });
  }

  // Reporting-frequency summary for a single device, derived from its rolling update-stats
  // window (see _recordUpdateStat) - purely computed from already-in-memory data, no
  // HomeyAPI round trip needed. Fetched on demand, same reasoning as getDeviceCapabilities
  // above: only ever needed for the one Details panel actually open.
  async getDeviceUpdateStats(deviceId) {
    const bucket = this._updateStats[deviceId] || { entries: [], maxGapMs: null, firstSeenTs: null };
    return {
      ...scanner.computeUpdateStats(
        bucket.entries, bucket.maxGapMs,
        this._getRecommendationSafetyFactor(deviceId), this._getRecommendationBasis(deviceId),
      ),
      firstSeenTs: bucket.firstSeenTs,
    };
  }

  // Same computation as getDeviceUpdateStats, for every device at once - used by the
  // Settings UI's "Empfehlungen" tab, which needs every device's recommendation to build
  // its list. Skips `entries` (only useful for the one-device Details view, would just be
  // dead weight repeated across ~300 devices in one response) and any device with nothing
  // recorded yet at all. firstSeenTs lets that tab filter out a device that's only been
  // observed for a few minutes, even if it already has 5+ samples - a user-configurable
  // "minimum observation period" there.
  async getAllUpdateStats() {
    const result = {};
    for (const [deviceId, bucket] of Object.entries(this._updateStats)) {
      const {
        avgIntervalMs, maxIntervalMs, recommendedHours,
      } = scanner.computeUpdateStats(
        bucket.entries, bucket.maxGapMs,
        this._getRecommendationSafetyFactor(deviceId), this._getRecommendationBasis(deviceId),
      );
      if (recommendedHours == null) continue;
      result[deviceId] = {
        avgIntervalMs, maxIntervalMs, recommendedHours, firstSeenTs: bucket.firstSeenTs,
      };
    }
    return result;
  }

  getStatus() {
    return {
      config: this.config,
      lastScan: this.lastScan,
    };
  }

  // Widget-facing summary: same counts/alarm as the Watchdog status device tile, plus
  // (unlike that capability-only tile) which devices are actually affected, since when,
  // and a category-specific detail.
  //
  // Every open widget asks for this once a minute, so it only looks up the few affected devices
  // in homey-api's in-memory copy. Zone names are the ones from the last scan.
  async getWidgetSummary() {
    this._noteActivity('Widget');
    await this._ensureApi();
    const devices = await this.api.devices.getDevices();
    const scanById = Object.fromEntries((this.lastScan?.all || []).map((d) => [d.id, d]));

    // Always one entry per flagged id, even if the device vanished from the live list
    // between the scan/confirmation and now (renamed/removed edge case) - silently
    // dropping it here would leave the detail list short of what the count promises.
    const buildEntries = (ids, category, extra) => ids
      .map((id) => {
        const raw = devices[id] || null;
        return {
          id,
          name: raw ? raw.name : id,
          zone: raw && raw.zone ? (this._zoneMap[raw.zone] || null) : null,
          since: this.problemSince[category][id] || null,
          ...extra(raw, id),
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));

    const notReportingIds = this._countedNotReportingIds();
    const lowBatteryIds = this.lastScan?.lowBattery || [];
    const unavailableIds = Array.from(this._confirmedUnavailable)
      .filter((id) => !this._isExcludedFromUnavailable(id));

    // scanById is keyed from the same scan notReportingIds/lowBatteryIds came from, so
    // it's looked up by the entry's own id - independent of whether the raw live device
    // lookup above succeeded.
    const notReporting = buildEntries(notReportingIds, 'notReporting', (raw, id) => ({
      lastUpdated: scanById[id]?.lastUpdated || null,
    }));
    const lowBattery = buildEntries(lowBatteryIds, 'lowBattery', (raw, id) => ({
      battery: scanById[id]?.battery || null,
      batteryValue: scanById[id]?.batteryValue ?? null,
      batteryTypes: raw ? this._batteryTypes(raw) : null,
      batteryTypeOverride: raw ? this._batteryTypeOverride(id) : null,
    }));
    const unavailable = buildEntries(unavailableIds, 'unavailable', (raw) => ({
      lastSeenAt: raw ? raw.lastSeenAt || null : null,
    }));

    const alarmIds = this._alarmIds();
    const alarmEntries = buildEntries(alarmIds, 'alarm', (raw, id) => ({
      alarms: scanById[id]?.alarms || [],
    }));

    const counts = {
      notReporting: notReportingIds.length,
      lowBattery: lowBatteryIds.length,
      unavailable: unavailableIds.length,
      alarm: alarmIds.length,
    };

    // Same formula as WatchdogDevice.updateCounts (drivers/watchdog/device.js), so the
    // widget's alarm state always matches the paired device tile's.
    const alarm = (this.config.alarmIncludesNotReporting !== false && counts.notReporting > 0)
      || (this.config.alarmIncludesUnavailable !== false && counts.unavailable > 0)
      || (this.config.alarmIncludesLowBattery !== false && counts.lowBattery > 0)
      || (this.config.alarmIncludesAlarm !== false && counts.alarm > 0);

    return {
      lastScanAt: this.lastScan?.generatedAt || null,
      counts,
      alarm,
      notReporting,
      lowBattery,
      unavailable,
      alarmDevices: alarmEntries,
    };
  }

  // ---------------------------------------------------------------------
  // Scanning
  // ---------------------------------------------------------------------

  async runScan(source = 'manual') {
    // De-dupe concurrent scan requests (interval + flow + settings button firing close together).
    if (this._scanPromise) return this._scanPromise;

    this._scanPromise = this._runScanInternal(source).finally(() => {
      this._scanPromise = null;
    });

    return this._scanPromise;
  }

  async _runScanInternal(source) {
    await this._ensureApi();

    this._noteActivity(`Scan ${source}`);
    this.log(`Starte Scan (Quelle: ${source})`);

    // $cache: false - once realtime-connected, getDevices() normally just returns the
    // in-memory cache and relies entirely on realtime events to keep it fresh. A missed
    // event (seen with a Bluetooth-relayed device) then leaves it stale forever, and a
    // "scan" would silently re-check the same stale snapshot. A scan should always see
    // the real current state, so this bypasses that cache explicitly.
    const rawDevices = await this.api.devices.getDevices({ $cache: false });
    const zones = await this.api.zones.getZones();
    this._zoneMap = Object.fromEntries(Object.values(zones).map((z) => [z.id, z.name]));

    // Extra safety net on top of _checkRealtimeConnection: catches a missed transition
    // immediately on every scan instead of waiting for the next healthcheck tick.
    const devices = {};
    for (const [id, device] of Object.entries(rawDevices)) {
      if (this._isOwnDevice(device)) continue;
      devices[id] = device;
      this._handleDeviceUpdate(device);
    }

    // A device deleted from Homey while it was confirmed-unavailable (or still mid-grace-
    // period) is never revisited by _handleDeviceUpdate above - that loop only runs for
    // devices that still exist. Left alone, its id sits in _confirmedUnavailable forever
    // (only a full app restart re-primes the whole map from scratch, via
    // _primeAvailabilityMap), inflating getUnavailableStatus()'s count/list - and the
    // widget/virtual device counters, which read the same set - past what's actually still
    // on Homey (confirmed live: 3 of 4 "unavailable" ids pointing at long-deleted devices).
    // Reconcile against the very device set this scan just fetched.
    let unavailablePruned = false;
    for (const id of Array.from(this._confirmedUnavailable)) {
      if (id in devices) continue;
      this._confirmedUnavailable.delete(id);
      this._availabilityMap.delete(id);
      delete this.problemSince.unavailable[id];
      unavailablePruned = true;
    }
    for (const id of Array.from(this._pendingUnavailableTimers.keys())) {
      if (!(id in devices)) this._cancelPendingUnavailableConfirmation(id);
    }
    for (const id of Array.from(this._deviceNames.keys())) {
      if (!(id in devices)) this._deviceNames.delete(id);
    }
    for (const id of Array.from(this._deviceConnections.keys())) {
      if (!(id in devices)) this._deviceConnections.delete(id);
    }
    if (unavailablePruned) {
      this._persistProblemSince();
      this._updateWatchdogDevice({ unavailableCount: this._countUnavailable() })
        .catch((err) => this.error('Watchdog-Gerät-Update fehlgeschlagen:', err));
    }

    // Same reconciliation as _confirmedUnavailable above, for the update-stats history -
    // a deleted device's entry would otherwise sit in settings forever.
    for (const id of Object.keys(this._updateStats)) {
      if (!(id in devices)) {
        delete this._updateStats[id];
        this._updateStatsDirty = true;
      }
    }

    const result = scanner.runScan({
      devices, zones, rules: this.rules, config: this.config, globalPause: this.isGloballyPaused(), timeZone: this._timeZone(),
    });

    // Opt-in "test before you alarm": for devices that would otherwise be newly/still
    // flagged this cycle, give them one live reachability nudge first - see _runAutoTests.
    await this._runAutoTests(result, devices);

    // Persisted/exposed scan snapshot is intentionally much leaner than `result`:
    // the Settings UI and condition cards only ever read id/status/battery/lastUpdated
    // per device and device ids for the not-reporting/low-battery lists - name, zone,
    // class, availability, and the (fully derivable, unused) `excluded` list would just
    // be duplicated write volume on every scan for no benefit. `result` itself stays
    // full for _fireEdgeTriggers below, which does need those fields.
    this.lastScan = {
      generatedAt: result.generatedAt,
      source,
      all: result.all.map((d) => ({
        id: d.id,
        status: d.status,
        battery: d.battery,
        lastUpdated: d.lastUpdated,
        ...(d.alarms ? { alarms: d.alarms } : {}),
      })),
      notReporting: result.notReporting.map((d) => d.id),
      lowBattery: result.lowBattery.map((d) => d.id),
      alarm: (result.alarm || []).map((d) => d.id),
    };
    // Only actually write to settings storage when the substantive result changed -
    // the in-memory copy above is always fresh regardless (live consumers, e.g. the
    // Settings UI's "last scan" timestamp, are unaffected), this only skips redundant
    // disk writes when a scan finds exactly the same thing as the previous one.
    const scanSignature = this._scanSignature(this.lastScan);
    if (scanSignature !== this._lastPersistedScanSignature) {
      this._lastPersistedScanSignature = scanSignature;
      this.homey.settings.set(SETTINGS_KEY_LAST_SCAN, this.lastScan);
    }

    // Batched like lastScan above, not written on every realtime event - see
    // _recordUpdateStat/_updateStatsDirty.
    if (this._updateStatsDirty) {
      this.homey.settings.set(SETTINGS_KEY_UPDATE_STATS, this._updateStats);
      this._updateStatsDirty = false;
    }

    // lowBatteryCount is deliberately NOT set here - _fireEdgeTriggers below applies the
    // confirmation delay first (see _getLowBatteryDelaySeconds) and updates it itself,
    // same as unavailableCount is only ever updated via _confirmUnavailable /
    // _handleDeviceUpdate rather than from the raw per-scan count.
    await this._updateWatchdogDevice({
      notReportingCount: this._countedNotReportingIds().length,
      alarmCount: this._alarmIds().length,
    });

    await this._fireEdgeTriggers(result);

    // Names, not just counts - a submitted diagnostic report only shows this log buffer,
    // and "9 offline" alone gives zero clue which devices unless the user separately
    // describes them. Capped so a large flagged set doesn't blow up the log line.
    const nameList = (entries) => {
      const names = entries.map((d) => d.name);
      const extra = names.length - 10;
      return names.length ? ` (${names.slice(0, 10).join(', ')}${extra > 0 ? ` +${extra} weitere` : ''})` : '';
    };
    this.log(`Scan abgeschlossen: ${result.all.length} Geräte, ${result.notReporting.length} offline${nameList(result.notReporting)}, ${result.lowBattery.length} Batteriewarnungen${nameList(result.lowBattery)}, ${(result.alarm || []).length} Alarme${nameList(result.alarm || [])}, ${this._memoryText()}`);

    return this.lastScan;
  }

  // Opt-in per-device feature (rule.autoTestOnStale): a device that would otherwise be
  // counted as "not reporting" this cycle instead gets one live capability round-trip
  // first (same mechanism as the manual "Test" button/action card). A successful test is
  // treated as a genuine sign of life - the entry is pulled back out of result.notReporting
  // (and result.all, same object references) before any of the counting/alarming below
  // ever sees it, so a device that only ever "speaks" when nudged (e.g. some sirens) never
  // has to be kept alive by an external script or a manually-built Flow. A failed test
  // (or a device with no testable capability at all) is left untouched - it falls straight
  // through to the normal not-reporting handling in _fireEdgeTriggers, exactly as before
  // this feature existed.
  //
  // Always logged either way (heal or not), so a device that needs this every single scan
  // - which is expected and fine for a "silent by design" device - stays discoverable
  // rather than just silently never alarming again. The per-device Flow trigger only fires
  // on heal if the user opted into that too (rule.autoTestTriggerOnHeal) - off by default,
  // since the whole point for most users is exactly to NOT be notified for these.
  async _runAutoTests(result, devices) {
    // Look the rule up once per entry here (not again inside the map below) - findRule is
    // O(1) now (see buildRuleIndex), but there's no reason to pay it twice regardless.
    const candidates = result.notReporting
      .map((entry) => ({ entry, rule: scanner.findRuleIndexed(entry, this._ruleIndex).rule }))
      .filter(({ rule }) => !!(rule && rule.autoTestOnStale));
    if (!candidates.length) return;

    await Promise.all(candidates.map(async ({ entry, rule }) => {
      const device = devices[entry.id];
      if (!device) return;

      const zoneName = entry.zone || '';
      const staleSince = entry.lastUpdated;

      try {
        const startedAt = Date.now();
        const { capabilityId } = await this._performCapabilityTest(device);
        const bucket = this._updateStats[device.id] || { entries: [], maxGapMs: null, firstSeenTs: null };
        bucket.autoTest = { capId: capabilityId, from: startedAt, to: Date.now() + AUTO_TEST_ECHO_MS };
        this._updateStats[device.id] = bucket;
        this._updateStatsDirty = true;

        entry.status = 'OK';
        entry.lastUpdated = scanner.formatDate(new Date());
        const idx = result.notReporting.indexOf(entry);
        if (idx !== -1) result.notReporting.splice(idx, 1);

        this._recordEvent('autoTestHeal', { device: entry.name, zone: zoneName });

        if (rule.autoTestTriggerOnHeal) {
          await this._triggerNotReporting
            ?.trigger({ device: entry.name || '', zone: zoneName, last_updated: staleSince || '' }, { deviceId: entry.id })
            .catch((err) => this.error('Trigger device_not_reporting (Auto-Test-Heal) fehlgeschlagen:', err));
        }
      } catch (err) {
        // Test itself failed - device really is unresponsive, not just quiet. Nothing to
        // do here: leave the entry in result.notReporting exactly as-is, so the normal
        // path below alarms it like any other not-reporting device.
        this.log(`Auto-Test für ${entry.name} fehlgeschlagen: ${err.message}`);
      }
    }));
  }

  async _fireEdgeTriggers(result) {
    const prevNotReporting = new Set(this.flagState.notReporting || []);
    const prevLowBattery = new Set(this.flagState.lowBattery || []);
    // Delay-confirmed subset of prevLowBattery (see _getLowBatteryDelaySeconds) - kept
    // separate from the raw set above so a device isn't re-fired every scan once
    // confirmed, and so the recovery logging below only fires for devices that were
    // actually confirmed/alerted, not every transient blip that recovered on its own
    // before its grace period even elapsed.
    const prevLowBatteryConfirmed = new Set(this.flagState.lowBatteryConfirmed || []);
    const nowNotReporting = new Set(result.notReporting.map((d) => d.id));
    const nowLowBattery = new Set(result.lowBattery.map((d) => d.id));

    const newlyNotReporting = result.notReporting.filter((d) => !prevNotReporting.has(d.id));
    // Raw newly-low-battery this scan, before any grace period - only used below to stamp
    // problemSince.lowBattery, the "since" anchor the confirmation check (below) measures
    // from. Everything user-facing (trigger/log/timeline/summary/virtual device counter)
    // waits for newlyLowBatteryConfirmed instead.
    const newlyLowBattery = result.lowBattery.filter((d) => !prevLowBattery.has(d.id));

    // A previously-flagged device only counts as genuinely resolved (recovered, "since"
    // cleared) if THIS scan actually re-evaluated it - i.e. it's present in `all`. One
    // that's simply missing from this round's results (a transient HomeyAPI hiccup, say)
    // is left exactly as it was instead of being silently dropped, so a later scan that
    // does see it again can still catch the real recovery - otherwise that device's
    // problem history is just lost, no log entry ever written.
    const scannedIds = new Set(result.all.map((d) => d.id));
    // Wider set for the flagState carry-forward below: also counts devices excluded by a
    // rule this round (present, just intentionally skipped) as "accounted for" - those
    // should still cleanly drop out (no forced-forever carry just because a device got
    // excluded), unlike a device missing from both because it's genuinely gone/hiccuped.
    const knownIds = new Set([...result.all, ...result.excluded].map((d) => d.id));

    // Positive counterpart to newlyNotReporting/newlyLowBattery, for the log only (no Flow
    // triggers/Timeline for these, wasn't asked for) - requested on the forum, so users see
    // recoveries, not just problems.
    const allById = new Map(result.all.map((d) => [d.id, d]));
    const recoveredNotReporting = [...prevNotReporting]
      .filter((id) => scannedIds.has(id) && !nowNotReporting.has(id))
      .map((id) => allById.get(id)).filter(Boolean);
    // Sourced from prevLowBatteryConfirmed (not the raw prevLowBattery) - a device that
    // was only ever a candidate, never actually confirmed/alerted, has nothing to
    // "recover" from as far as the log is concerned (see forum report re: transient
    // battery blips).
    const recoveredLowBattery = [...prevLowBatteryConfirmed]
      .filter((id) => scannedIds.has(id) && !nowLowBattery.has(id))
      .map((id) => allById.get(id)).filter(Boolean);
    // "Ignore not reporting" devices leave the log/summary/timeline out entirely, in both
    // directions (see _isExcludedFromNotReporting) - per-device trigger stays below.
    const countedRecoveredNotReporting = recoveredNotReporting.filter((d) => !this._isExcludedFromNotReporting(d.id));
    for (const device of countedRecoveredNotReporting) {
      this._recordEvent('notReportingRecovered', { device: device.name, zone: device.zone });
    }
    for (const device of recoveredLowBattery) {
      this._recordEvent('lowBatteryRecovered', { device: device.name, zone: device.zone });
    }

    if (countedRecoveredNotReporting.length) {
      const devicesList = formatNameList(countedRecoveredNotReporting.map((d) => d.name), this.homey);

      await this._triggerReportingAgainSummary
        ?.trigger({ count: countedRecoveredNotReporting.length, devices: devicesList })
        .catch((err) => this.error('Trigger devices_reporting_again_summary fehlgeschlagen:', err));

      this._notifyTimeline(this.homey.__('backend.timelineReportingAgain', { count: countedRecoveredNotReporting.length, devices: devicesList }), 'notReporting');
    }

    if (recoveredLowBattery.length) {
      const devicesList = formatNameList(recoveredLowBattery.map((d) => d.name), this.homey);

      await this._triggerBatteryOkAgainSummary
        ?.trigger({ count: recoveredLowBattery.length, devices: devicesList })
        .catch((err) => this.error('Trigger devices_battery_ok_again_summary fehlgeschlagen:', err));

      this._notifyTimeline(this.homey.__('backend.timelineBatteryOkAgain', { count: recoveredLowBattery.length, devices: devicesList }), 'lowBattery');
    }

    // "Since" bookkeeping for the widget detail view - set when a device newly enters a
    // category, cleared when it leaves again (independent of the trigger/log logic below).
    // Deliberately stays instantaneous/raw (not delay-gated) - same as the widget itself,
    // and it's the anchor the low-battery confirmation check right below measures from.
    for (const id of prevNotReporting) {
      if (scannedIds.has(id) && !nowNotReporting.has(id)) delete this.problemSince.notReporting[id];
    }
    for (const id of prevLowBattery) {
      if (scannedIds.has(id) && !nowLowBattery.has(id)) delete this.problemSince.lowBattery[id];
    }
    for (const device of newlyNotReporting) this.problemSince.notReporting[device.id] = Date.now();
    for (const device of newlyLowBattery) this.problemSince.lowBattery[device.id] = Date.now();

    // Low-battery confirmation (mirrors the unavailable grace period - see
    // _getLowBatteryDelaySeconds): a device already confirmed on a previous scan stays
    // confirmed for as long as it's still in this scan's raw low-battery set; a device
    // seen low for the first time (or still pending) only confirms once problemSince has
    // aged past its configured delay. A device that recovers before ever reaching this
    // never fires anything below - exactly the transient-blip case this exists to filter.
    const nowLowBatteryConfirmed = new Set();
    for (const device of result.lowBattery) {
      if (prevLowBatteryConfirmed.has(device.id)) {
        nowLowBatteryConfirmed.add(device.id);
        continue;
      }
      const since = this.problemSince.lowBattery[device.id];
      const delayMs = this._getLowBatteryDelaySeconds(device.id) * 1000;
      if (since != null && Date.now() - since >= delayMs) nowLowBatteryConfirmed.add(device.id);
    }
    const newlyLowBatteryConfirmed = result.lowBattery
      .filter((d) => nowLowBatteryConfirmed.has(d.id) && !prevLowBatteryConfirmed.has(d.id));

    for (const device of newlyNotReporting) {
      await this._triggerNotReporting
        ?.trigger({
          device: device.name || '',
          zone: device.zone || '',
          last_updated: device.lastUpdated || '',
        }, { deviceId: device.id })
        .catch((err) => this.error('Trigger device_not_reporting fehlgeschlagen:', err));

      if (!this._isExcludedFromNotReporting(device.id)) this._recordEvent('notReporting', { device: device.name, zone: device.zone, detail: device.lastUpdated });
    }

    for (const device of newlyLowBatteryConfirmed) {
      await this._triggerBatteryLow
        ?.trigger({
          device: device.name || '',
          zone: device.zone || '',
          battery: device.battery || '',
        }, { deviceId: device.id })
        .catch((err) => this.error('Trigger device_battery_low fehlgeschlagen:', err));

      this._recordEvent('lowBattery', { device: device.name, zone: device.zone, detail: device.battery });
    }

    const countedNewlyNotReporting = newlyNotReporting.filter((d) => !this._isExcludedFromNotReporting(d.id));
    if (countedNewlyNotReporting.length) {
      const devicesList = formatNameList(countedNewlyNotReporting.map((d) => d.name), this.homey);

      await this._triggerNotReportingSummary
        ?.trigger({ count: countedNewlyNotReporting.length, devices: devicesList })
        .catch((err) => this.error('Trigger devices_not_reporting_summary fehlgeschlagen:', err));

      this._notifyTimeline(this.homey.__('backend.timelineNotReporting', { count: countedNewlyNotReporting.length, devices: devicesList }), 'notReporting');
    }

    if (newlyLowBatteryConfirmed.length) {
      const devicesList = formatNameList(newlyLowBatteryConfirmed.map((d) => d.name), this.homey);

      await this._triggerBatteryLowSummary
        ?.trigger({ count: newlyLowBatteryConfirmed.length, devices: devicesList })
        .catch((err) => this.error('Trigger devices_low_battery_summary fehlgeschlagen:', err));

      this._notifyTimeline(this.homey.__('backend.timelineLowBattery', { count: newlyLowBatteryConfirmed.length, devices: devicesList }), 'lowBattery');
    }

    // "Watch alarms": newly active / cleared since the last scan. Same scannedIds rule as the
    // other categories - a device missing from this round keeps its state (carried below).
    if (!this.problemSince.alarm) this.problemSince.alarm = {};
    const prevAlarm = new Set(this.flagState.alarm || []);
    const resultAlarm = result.alarm || [];
    const nowAlarm = new Set(resultAlarm.map((d) => d.id));
    const alarmLabel = (d) => `${d.name} (${(d.alarms || []).map((a) => a.title).join(', ')})`;
    const newlyAlarm = resultAlarm.filter((d) => !prevAlarm.has(d.id));
    // A device whose alarms were all unticked in the meantime is not "cleared" - the alarm may
    // well still be on, the user just stopped watching it. It drops out silently.
    const stillWatched = (id) => {
      if (!this.config.alarmWatchEnabled) return false;
      const { rule } = scanner.findRuleIndexed({ id }, this._ruleIndex);
      return !!(rule && Array.isArray(rule.alarmCapabilities) && rule.alarmCapabilities.length);
    };
    const clearedAlarm = [...prevAlarm]
      .filter((id) => scannedIds.has(id) && !nowAlarm.has(id) && stillWatched(id))
      .map((id) => allById.get(id)).filter(Boolean);

    for (const id of prevAlarm) {
      if (scannedIds.has(id) && !nowAlarm.has(id)) delete this.problemSince.alarm[id];
    }
    for (const device of newlyAlarm) {
      await this._triggerAlarmActive
        ?.trigger({
          device: device.name || '',
          zone: device.zone || '',
          alarms: (device.alarms || []).map((a) => a.title).join(', '),
        }, { deviceId: device.id })
        .catch((err) => this.error('Trigger device_alarm_active fehlgeschlagen:', err));
      this.problemSince.alarm[device.id] = Date.now();
      this._recordEvent('alarm', { device: device.name, zone: device.zone, detail: (device.alarms || []).map((a) => a.title).join(', ') });
    }
    for (const device of clearedAlarm) {
      this._recordEvent('alarmCleared', { device: device.name, zone: device.zone });
    }

    if (newlyAlarm.length) {
      const devicesList = formatNameList(newlyAlarm.map(alarmLabel), this.homey);

      await this._triggerAlarmSummary
        ?.trigger({ count: newlyAlarm.length, devices: devicesList })
        .catch((err) => this.error('Trigger devices_alarm_summary fehlgeschlagen:', err));

      this._notifyTimeline(this.homey.__('backend.timelineAlarm', { count: newlyAlarm.length, devices: devicesList }), 'alarm');
    }

    if (clearedAlarm.length) {
      const devicesList = formatNameList(clearedAlarm.map((d) => d.name), this.homey);

      await this._triggerAlarmClearedSummary
        ?.trigger({ count: clearedAlarm.length, devices: devicesList })
        .catch((err) => this.error('Trigger devices_alarm_cleared_summary fehlgeschlagen:', err));

      this._notifyTimeline(this.homey.__('backend.timelineAlarmCleared', { count: clearedAlarm.length, devices: devicesList }), 'alarm');
    }

    // Carry forward anything genuinely missing from this round entirely (see knownIds
    // above) - a device excluded by rule this round still cleanly drops out below, same
    // as before this fix; only a device Homey didn't account for at all keeps its old
    // flagged state until a future scan can actually re-confirm it one way or the other.
    // A device that is merely paused (its own pause, or the global one) keeps its flagged state
    // too: otherwise every ongoing problem would be announced as "newly found" again the moment
    // the pause ends. (A device excluded outright, "monitored" off, still drops out cleanly.)
    const pausedIds = new Set((result.excluded || []).filter((d) => d.reason === 'paused').map((d) => d.id));
    // Missing from two scans in a row = deleted from Homey, not a hiccup: forget it, otherwise
    // e.g. a removed low-battery device keeps the virtual device's counter and alarm on forever.
    const missedBefore = this._missingFlaggedIds || new Set();
    this._missingFlaggedIds = new Set([...prevNotReporting, ...prevLowBattery, ...prevLowBatteryConfirmed, ...prevAlarm]
      .filter((id) => !knownIds.has(id)));
    const keepFlag = (id) => (knownIds.has(id) ? pausedIds.has(id) : !missedBefore.has(id));
    const carriedNotReporting = [...prevNotReporting].filter(keepFlag);
    const carriedLowBattery = [...prevLowBattery].filter(keepFlag);
    const carriedLowBatteryConfirmed = [...prevLowBatteryConfirmed].filter(keepFlag);
    const carriedAlarm = [...prevAlarm].filter(keepFlag);

    this.flagState = {
      notReporting: [...result.notReporting.map((d) => d.id), ...carriedNotReporting],
      lowBattery: [...result.lowBattery.map((d) => d.id), ...carriedLowBattery],
      lowBatteryConfirmed: [...nowLowBatteryConfirmed, ...carriedLowBatteryConfirmed],
      alarm: [...nowAlarm, ...carriedAlarm],
    };
    this.homey.settings.set(SETTINGS_KEY_FLAG_STATE, this.flagState);

    // Keep problemSince.notReporting / .lowBattery from silently accumulating orphans.
    // The recovery loops above only prune an entry when the device is still in flagState
    // AND was re-scanned this round (scannedIds = result.all only). A device that instead
    // gets excluded outright while flagged leaves flagState cleanly (it's in knownIds, so
    // not carried - a merely paused one is carried, see above) but its problemSince entry
    // is skipped (it's in result.excluded, not scannedIds) - so it would sit there
    // forever. Enforce the invariant directly: these
    // maps only ever hold ids that are currently flagged. (problemSince.unavailable is
    // managed separately and already self-heals in _primeAvailabilityMap.)
    const pruneSince = (map, keepIds) => {
      const keep = new Set(keepIds);
      for (const key of Object.keys(map)) {
        if (!keep.has(key)) delete map[key];
      }
    };
    pruneSince(this.problemSince.notReporting, this.flagState.notReporting);
    pruneSince(this.problemSince.lowBattery, this.flagState.lowBattery);
    pruneSince(this.problemSince.alarm, this.flagState.alarm);

    this._persistProblemSince();

    // Virtual device counter/alarm - gated by confirmation same as the trigger/log/
    // timeline above (see _getLowBatteryDelaySeconds), deliberately NOT the raw
    // result.lowBattery.length the Settings UI/widget/condition cards use.
    await this._updateWatchdogDevice({
      lowBatteryCount: this.flagState.lowBatteryConfirmed.filter((id) => !pausedIds.has(id)).length,
    });
  }

}

module.exports = DeviceWatchdogApp;
