'use strict';

const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

// app.js needs the Homey runtime ('homey') - stand in for it just long enough to load the class.
const realLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === 'homey') return { App: class {} };
  if (request === 'homey-api') return { HomeyAPI: {} };
  return realLoad.call(this, request, ...rest);
};
const DeviceWatchdogApp = require('../app');

Module._load = realLoad;

const scanner = require('../lib/scanner');
const { DEFAULT_CONFIG } = require('../lib/defaults');

const en = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'locales', 'en.json'), 'utf8'));

const realDateNow = Date.now;
// File-level on purpose: every test below fakes the clock through makeApp(), none may leak it.
// eslint-disable-next-line mocha/no-top-level-hooks
afterEach(() => {
  Date.now = realDateNow;
});

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const BASE = 1.8e12;

// A DeviceWatchdogApp instance without Homey: enough state for the methods under test, a fake
// clock (Date.now) and a fake scheduler (homey.setTimeout) that only moves when advance() is called.
function makeApp(configOverrides = {}) {
  let now = 0;
  const timers = [];
  const timeline = [];
  const calls = {
    watchdogDevice: [], scans: [], settings: [], events: [],
  };
  Date.now = () => BASE + now;

  const app = Object.create(DeviceWatchdogApp.prototype);
  app.config = { ...DEFAULT_CONFIG, timelineNotifications: true, ...configOverrides };
  app.homey = {
    manifest: { id: 'com.rickd.devicewatchdog' },
    clock: { getTimezone: () => 'Europe/Zurich' },
    setTimeout: (fn, ms) => {
      const timer = { fn, at: now + ms }; timers.push(timer); return timer;
    },
    clearTimeout: (timer) => {
      if (timer) timer.cancelled = true;
    },
    setInterval: () => ({}),
    clearInterval: () => {},
    settings: { set: (key, value) => calls.settings.push([key, value]) },
    notifications: {
      createNotification: async ({ excerpt }) => {
        timeline.push(excerpt);
      },
    },
    drivers: {
      getDriver() {
        throw new Error('no virtual device in tests');
      },
    },
    __: (key, vars) => {
      let text = key.split('.').reduce((o, k) => (o ? o[k] : undefined), en);
      Object.entries(vars || {}).forEach(([k, v]) => {
        text = text.split(`__${k}__`).join(v);
      });
      return text;
    },
  };
  app.error = () => {};
  app.log = () => {};
  app._globalPauseTimer = null;
  app._startupGraceTimer = null;
  app._intervalTimer = null;
  app._ruleIndex = scanner.buildRuleIndex([]);
  app.rules = [];
  app._zoneMap = {};
  app._availabilityMap = new Map();
  app._deviceNames = new Map();
  app._deviceConnections = new Map();
  app._confirmedUnavailable = new Set();
  app._pendingUnavailableTimers = new Map();
  app._unavailableBatch = new Set();
  app._unavailableBatchTimer = null;
  app._availableAgainBatch = new Map();
  app._availableAgainBatchTimer = null;
  app._unavailableStartedAt = new Map();
  app._valueWatchers = new Map();
  app._valueWatchFired = {};
  app.problemSince = { unavailable: {}, notReporting: {}, lowBattery: {} };
  app.flagState = { notReporting: [], lowBattery: [], lowBatteryConfirmed: [] };
  app._recordEvent = (type, data) => calls.events.push([type, data && data.device]);
  app._recordUpdateStat = () => {};
  app._updateWatchdogDevice = async (counts) => {
    calls.watchdogDevice.push(counts);
  };
  app.runScan = async (source) => {
    calls.scans.push(source);
  };
  app._triggerUnavailable = null;
  app._triggerUnavailableSummary = null;
  app._triggerAvailableAgainSummary = null;

  const advance = (ms) => {
    const end = now + ms;
    for (;;) {
      const due = timers.filter((t) => !t.cancelled && !t.done && t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      now = due.at;
      due.done = true;
      due.fn();
    }
    now = end;
  };

  return {
    app, advance, timeline, calls, timers, nowMs: () => BASE + now,
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));
const device = (id, name, available) => ({ id, name, available });

describe('timeline notifications', () => {
  test('nothing is written while the master switch is off', () => {
    const { app, timeline } = makeApp({ timelineNotifications: false });
    app._notifyTimeline('x', 'unavailable');
    assert.deepEqual(timeline, []);
  });

  test('with all categories on (the default) every kind of entry is written', async () => {
    const { app, timeline } = makeApp();
    ['unavailable', 'notReporting', 'lowBattery'].forEach((category) => app._notifyTimeline(category, category));
    await flush();
    assert.deepEqual(timeline, ['unavailable', 'notReporting', 'lowBattery']);
  });

  test('a category that is switched off is filtered, the others still go through', async () => {
    const { app, timeline } = makeApp({ timelineIncludesNotReporting: false, timelineIncludesLowBattery: false });
    ['unavailable', 'notReporting', 'lowBattery'].forEach((category) => app._notifyTimeline(category, category));
    await flush();
    assert.deepEqual(timeline, ['unavailable']);
  });

  test('a config saved before the per-category switches existed behaves like "all on"', async () => {
    const { app, timeline } = makeApp();
    delete app.config.timelineIncludesNotReporting;
    app._notifyTimeline('nr', 'notReporting');
    await flush();
    assert.deepEqual(timeline, ['nr']);
  });
});

describe('unavailable devices and the timeline', () => {
  test('an outage shorter than the delay never shows up at all', () => {
    const { app, advance, timeline } = makeApp({ unavailableDelaySeconds: 10 });
    app._availabilityMap.set('airco', true);
    app._handleDeviceUpdate(device('airco', 'Airco', false));
    advance(5 * SECOND);
    app._handleDeviceUpdate(device('airco', 'Airco', true));
    advance(30 * SECOND);
    assert.deepEqual(timeline, []);
    assert.equal(app._unavailableStartedAt.size, 0);
  });

  test('a longer outage writes two entries (each ~3 s after its event) and names the duration', () => {
    const { app, advance, timeline } = makeApp({ unavailableDelaySeconds: 10 });
    app._availabilityMap.set('airco', true);
    app._handleDeviceUpdate(device('airco', 'Airco', false));
    advance(11 * SECOND);
    app._handleDeviceUpdate(device('airco', 'Airco', true));
    advance(10 * SECOND);
    assert.equal(timeline.length, 2);
    assert.equal(timeline[0], '🔌 1 device(s) unavailable: Airco');
    assert.equal(timeline[1], '🟢 1 device(s) available again: Airco (after 11 s)');
  });

  test('several devices coming back together are listed with their own durations', () => {
    const { app, advance, timeline } = makeApp();
    app._availabilityMap.set('a', true);
    app._availabilityMap.set('b', true);
    app._handleDeviceUpdate(device('a', 'Airco', false));
    app._handleDeviceUpdate(device('b', 'Plug', false));
    advance(40 * SECOND);
    app._handleDeviceUpdate(device('a', 'Airco', true));
    advance(1 * SECOND);
    app._handleDeviceUpdate(device('b', 'Plug', true));
    advance(10 * SECOND);
    assert.ok(timeline[timeline.length - 1].endsWith('Airco (after 40 s), Plug (after 41 s)'));
  });

  test('the Flow token of the "available again" summary stays plain names', () => {
    const { app, advance } = makeApp();
    const tokens = [];
    app._triggerAvailableAgainSummary = {
      trigger: (t) => {
        tokens.push(t); return Promise.resolve();
      },
    };
    app._availabilityMap.set('airco', true);
    app._handleDeviceUpdate(device('airco', 'Airco', false));
    advance(20 * SECOND);
    app._handleDeviceUpdate(device('airco', 'Airco', true));
    advance(10 * SECOND);
    assert.deepEqual(tokens.map((t) => t.devices), ['Airco']);
  });

  test('a device that was already down when the app started has no known duration', () => {
    const { app, advance, timeline } = makeApp();
    app._availabilityMap.set('airco', false);
    app._confirmedUnavailable.add('airco');
    app._handleDeviceUpdate(device('airco', 'Airco', true));
    advance(10 * SECOND);
    assert.equal(timeline[0], '🟢 1 device(s) available again: Airco');
  });

  test('"available again" respects the unavailable category switch', () => {
    const { app, advance, timeline } = makeApp({ timelineIncludesUnavailable: false });
    app._availabilityMap.set('airco', true);
    app._handleDeviceUpdate(device('airco', 'Airco', false));
    advance(20 * SECOND);
    app._handleDeviceUpdate(device('airco', 'Airco', true));
    advance(10 * SECOND);
    assert.deepEqual(timeline, []);
  });
});

describe('global pause', () => {
  test('isGloballyPaused is only true for a future timestamp', () => {
    const { app, nowMs } = makeApp();
    assert.equal(app.isGloballyPaused(), false);
    app.config.globalPausedUntilMs = nowMs() + HOUR;
    assert.equal(app.isGloballyPaused(), true);
    app.config.globalPausedUntilMs = nowMs() - 1;
    assert.equal(app.isGloballyPaused(), false);
    app.config.globalPausedUntilMs = 'tomorrow';
    assert.equal(app.isGloballyPaused(), false);
  });

  test('while paused every device counts as not monitored and excluded from "unavailable", even without a rule', () => {
    const { app, nowMs } = makeApp();
    assert.equal(app._isMonitored('any'), true);
    assert.equal(app._isExcludedFromUnavailable('any'), false);
    app.config.globalPausedUntilMs = nowMs() + HOUR;
    assert.equal(app._isMonitored('any'), false);
    assert.equal(app._isExcludedFromUnavailable('any'), true);
  });

  test('pauseGlobalFor stores the end time, persists it, arms the timer and refreshes once', async () => {
    const {
      app, calls, timers, nowMs,
    } = makeApp();
    const before = nowMs();
    await app.pauseGlobalFor(2, 'hours');

    assert.equal(app.config.globalPausedUntilMs, before + 2 * HOUR);
    assert.equal(app.isGloballyPaused(), true);
    assert.ok(calls.settings.some(([key, value]) => key === 'config' && value.globalPausedUntilMs === before + 2 * HOUR));
    assert.equal(timers.filter((t) => !t.cancelled).length, 1);
    assert.deepEqual(calls.watchdogDevice, [{ unavailableCount: 0 }]);
    assert.deepEqual(calls.scans, ['pause']);
  });

  test('a pause longer than a year is rejected as a typo', async () => {
    const { app } = makeApp();
    await app.pauseGlobalFor(364, 'hours');
    await app.resumeGlobal();
    await assert.rejects(() => app.pauseGlobalFor(366 * 24, 'hours'), /Invalid pause/);
    await assert.rejects(() => app.pauseGlobalFor(1e12, 'hours'), /Invalid pause/);
    assert.equal(app.config.globalPausedUntilMs, null);
  });

  test('pauseGlobalFor in minutes', async () => {
    const { app, nowMs } = makeApp();
    const before = nowMs();
    await app.pauseGlobalFor('30', 'minutes');
    assert.equal(app.config.globalPausedUntilMs, before + 30 * MINUTE);
  });

  test('a pause that is not a positive amount is rejected and changes nothing', async () => {
    const { app, calls } = makeApp();
    for (const bad of [0, -5, 'abc', null, undefined, NaN]) {
      await assert.rejects(() => app.pauseGlobalFor(bad, 'hours'), /Invalid pause/);
    }
    assert.equal(app.config.globalPausedUntilMs, null);
    assert.deepEqual(calls.scans, []);
  });

  test('pauseGlobalUntilTime pauses until the next occurrence of that time on the Homey clock', async () => {
    const { app, nowMs } = makeApp();
    const before = nowMs();
    await app.pauseGlobalUntilTime('06:00');
    const ms = app.config.globalPausedUntilMs - before;
    assert.ok(ms > 0 && ms <= 24 * HOUR);
    // 06:00 Zurich time, whatever "now" is
    const hourInZurich = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Zurich', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).format(new Date(app.config.globalPausedUntilMs));
    assert.equal(hourInZurich, '06:00');
  });

  describe('pauseGlobalUntilDateTime (the picker in the Devices tab)', () => {
    // The wall clock of Zurich (the stubbed Homey zone), `offsetMs` from now, as YYYY-MM-DDTHH:mm
    const zurichWallClock = (offsetMs) => {
      const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Europe/Zurich', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
      }).formatToParts(new Date(BASE + offsetMs));
      const get = (type) => parts.find((p) => p.type === type).value;
      return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}`;
    };

    test('pauses until that wall-clock time on the Homey clock (within the minute it is given in)', async () => {
      const { app, nowMs } = makeApp();
      await app.pauseGlobalUntilDateTime(zurichWallClock(2 * HOUR));
      const until = app.config.globalPausedUntilMs;
      assert.ok(Math.abs(until - (nowMs() + 2 * HOUR)) <= MINUTE, `${until - nowMs()} ms from now`);
      assert.equal(app.isGloballyPaused(), true);
    });

    test('a bare date lasts through the end of that day', async () => {
      const { app } = makeApp();
      const tomorrow = zurichWallClock(24 * HOUR).slice(0, 10);
      await app.pauseGlobalUntilDateTime(tomorrow);
      const endOfDay = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Europe/Zurich', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
      }).format(new Date(app.config.globalPausedUntilMs));
      assert.equal(endOfDay, '23:59:59');
    });

    test('a time in the past, nonsense and an empty value are rejected', async () => {
      const { app, calls } = makeApp();
      for (const bad of [zurichWallClock(-HOUR), 'nonsense', '', null, '2026-13-45T10:00']) {
        await assert.rejects(() => app.pauseGlobalUntilDateTime(bad), /Invalid pause/, String(bad));
      }
      assert.equal(app.config.globalPausedUntilMs, null);
      assert.deepEqual(calls.scans, []);
    });

    test('more than a year ahead is rejected as a typo', async () => {
      const { app } = makeApp();
      await assert.rejects(() => app.pauseGlobalUntilDateTime(zurichWallClock(400 * 24 * HOUR)), /Invalid pause/);
    });
  });

  test('pauseGlobalUntilTime rejects something that is not a time', async () => {
    const { app } = makeApp();
    await assert.rejects(() => app.pauseGlobalUntilTime('later'), /Invalid pause/);
    assert.equal(app.config.globalPausedUntilMs, null);
  });

  test('resumeGlobal ends the pause, disarms the timer and refreshes', async () => {
    const { app, calls, timers } = makeApp();
    await app.pauseGlobalFor(1, 'hours');
    calls.scans.length = 0;
    calls.watchdogDevice.length = 0;

    await app.resumeGlobal();

    assert.equal(app.config.globalPausedUntilMs, null);
    assert.equal(app.isGloballyPaused(), false);
    assert.equal(timers.filter((t) => !t.cancelled).length, 0);
    assert.deepEqual(calls.scans, ['pause']);
    assert.equal(calls.watchdogDevice.length, 1);
  });

  test('resumeGlobal does nothing when Watchdog is not paused', async () => {
    const { app, calls } = makeApp();
    await app.resumeGlobal();
    assert.deepEqual(calls.scans, []);
    assert.deepEqual(calls.watchdogDevice, []);
  });

  test('the pause ends by itself when the time is up, with one refresh', async () => {
    const { app, advance, calls } = makeApp();
    await app.pauseGlobalFor(10, 'minutes');
    calls.scans.length = 0;

    advance(9 * MINUTE);
    await flush();
    assert.equal(app.isGloballyPaused(), true);
    assert.deepEqual(calls.scans, []);

    advance(2 * MINUTE);
    await flush();
    assert.equal(app.isGloballyPaused(), false);
    assert.equal(app.config.globalPausedUntilMs, null);
    assert.deepEqual(calls.scans, ['pause']);
  });

  test('a pause that already ran out while the app was off is just cleared, without a scan', () => {
    const { app, calls, nowMs } = makeApp({ globalPausedUntilMs: BASE - HOUR });
    assert.ok(nowMs() > app.config.globalPausedUntilMs);
    app._scheduleGlobalPauseEnd();
    assert.equal(app.config.globalPausedUntilMs, null);
    assert.deepEqual(calls.scans, []);
  });

  test('a pause still running after a restart of the app re-arms its timer', () => {
    const { app, timers, nowMs } = makeApp();
    app.config.globalPausedUntilMs = nowMs() + 3 * HOUR;
    app._scheduleGlobalPauseEnd();
    assert.equal(timers.filter((t) => !t.cancelled).length, 1);
    assert.equal(app.isGloballyPaused(), true);
  });

  test('a pause longer than the timer limit re-arms instead of ending early', async () => {
    const {
      app, advance, timers, nowMs,
    } = makeApp();
    const sixtyDays = 60 * 24 * HOUR;
    app.config.globalPausedUntilMs = nowMs() + sixtyDays;
    app._scheduleGlobalPauseEnd();
    assert.ok(timers[0].at <= 2147483647, 'first timer is capped');

    advance(2147483647);
    await flush();
    assert.equal(app.isGloballyPaused(), true, 'still paused after the first timer');
    assert.equal(timers.filter((t) => !t.cancelled && !t.done).length, 1, 'a new timer is armed');
  });

  test('a device\'s own, longer pause is untouched by the global pause and still applies after it ends', async () => {
    const { app, nowMs } = makeApp();
    const local = (ms) => {
      const d = new Date(ms);
      const pad = (n) => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
    };
    const rules = [{
      id: 'r1', matchType: 'id', matchValue: 'seasonal', pausedUntil: local(nowMs() + 72 * HOUR),
    }];
    app.rules = rules;
    app._ruleIndex = scanner.buildRuleIndex(rules);

    assert.equal(app._isMonitored('seasonal'), false, 'paused on its own');
    assert.equal(app._isMonitored('other'), true);

    await app.pauseGlobalFor(1, 'hours');
    assert.equal(app._isMonitored('seasonal'), false);
    assert.equal(app._isMonitored('other'), false, 'global pause covers everything');
    assert.equal(app.rules[0].pausedUntil, rules[0].pausedUntil, 'the device\'s own rule is not rewritten');

    await app.resumeGlobal();
    assert.equal(app._isMonitored('seasonal'), false, 'its own pause keeps running');
    assert.equal(app._isMonitored('other'), true, 'everything else is monitored again');
  });

  test('saving the settings keeps a running pause, even if the posted config does not mention it', async () => {
    const { app, nowMs } = makeApp();
    const until = nowMs() + HOUR;
    app.config.globalPausedUntilMs = until;

    await app.saveConfig({ config: { scanIntervalMinutes: 30 } });
    assert.equal(app.config.globalPausedUntilMs, until);
    assert.equal(app.config.scanIntervalMinutes, 30);

    await app.saveConfig({ config: { scanIntervalMinutes: 30, globalPausedUntilMs: null } });
    assert.equal(app.config.globalPausedUntilMs, until, 'a posted value cannot change it');
  });

  test('"reset to factory settings" also ends a running pause', async () => {
    const { app, nowMs, timers } = makeApp();
    app.config.globalPausedUntilMs = nowMs() + HOUR;
    app._scheduleGlobalPauseEnd();

    await app.resetSettings();

    assert.equal(app.config.globalPausedUntilMs, null);
    assert.equal(timers.filter((t) => !t.cancelled && !t.done).length, 0);
  });
});

describe('a device\'s own pause', () => {
  const zurichWallClock = (offsetMs) => {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Zurich', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date(Date.now() + offsetMs));
    const get = (type) => parts.find((p) => p.type === type).value;
    return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}`;
  };
  const withRule = (app, pausedUntil) => {
    app.rules = [{
      id: 'r1', matchType: 'id', matchValue: 'dev', pausedUntil,
    }];
    app._ruleIndex = scanner.buildRuleIndex(app.rules);
  };

  test('a time is read on the Homey\'s clock: half an hour ago (Zurich) is over, half an hour ahead still pauses', () => {
    const { app } = makeApp();
    withRule(app, zurichWallClock(-30 * MINUTE));
    assert.equal(app._isMonitored('dev'), true, 'a UTC process used to keep this paused for another hour or two');
    assert.equal(app._isExcludedFromUnavailable('dev'), false);

    withRule(app, zurichWallClock(30 * MINUTE));
    assert.equal(app._isMonitored('dev'), false);
    assert.equal(app._isExcludedFromUnavailable('dev'), true);
  });

  test('without a usable Homey time zone the process zone is used instead of crashing', () => {
    const { app } = makeApp();
    app.homey.clock = undefined;
    assert.equal(app._timeZone(), undefined);
    app.homey.clock = { getTimezone: () => 'Not/AZone' };
    assert.equal(app._timeZone(), undefined);
    withRule(app, '2000-01-01T00:00');
    assert.equal(app._isMonitored('dev'), true);
  });

  test('pauseDevice stores whatever pausedUntil it is given on the device\'s rule', async () => {
    const { app } = makeApp();
    app._ensureApi = async () => {};
    app.api = { devices: { getDevice: async () => ({ name: 'Plug' }) } };
    let saved;
    app.saveConfig = async ({ rules }) => {
      saved = rules;
    };

    await app.pauseDevice('dev', '2026-11-05T14:30');

    assert.equal(saved.length, 1);
    assert.equal(saved[0].matchValue, 'dev');
    assert.equal(saved[0].pausedUntil, '2026-11-05T14:30');
  });
});

describe('"Devices with a problem" on the virtual device', () => {
  // Forum request (Victor_Bicknese): a device that is both unreachable and not reporting showed up
  // as 2 (one in each counter) - the total must count every device once.
  function makeProblemApp({
    notReporting = [], unavailable = [], lowBattery = [], rules = [], config = {},
  } = {}) {
    const ctx = makeApp(config);
    const { app } = ctx;
    app.lastScan = { notReporting, lowBattery: [], all: [] };
    app._confirmedUnavailable = new Set(unavailable);
    app.flagState = { notReporting, lowBattery, lowBatteryConfirmed: lowBattery };
    app.rules = rules;
    app._ruleIndex = scanner.buildRuleIndex(rules);
    return ctx;
  }

  test('a device that is both unavailable and not reporting counts once', () => {
    const { app } = makeProblemApp({ notReporting: ['a', 'b'], unavailable: ['b', 'c'] });
    assert.equal(app._countProblemDevices(), 3, 'a, b, c - not 4');
  });

  test('a device in all three categories is still one device', () => {
    const { app } = makeProblemApp({ notReporting: ['a'], unavailable: ['a'], lowBattery: ['a'] });
    assert.equal(app._countProblemDevices(), 1);
  });

  test('is 0 when nothing is wrong, also before the first scan', () => {
    const { app } = makeProblemApp();
    assert.equal(app._countProblemDevices(), 0);
    app.lastScan = null;
    app.flagState = null;
    assert.equal(app._countProblemDevices(), 0);
  });

  test('follows the three "Virtual device alarm" switches', () => {
    const base = { notReporting: ['a'], unavailable: ['b'], lowBattery: ['c'] };
    assert.equal(makeProblemApp(base).app._countProblemDevices(), 3);
    assert.equal(makeProblemApp({ ...base, config: { alarmIncludesLowBattery: false } }).app._countProblemDevices(), 2);
    assert.equal(makeProblemApp({ ...base, config: { alarmIncludesNotReporting: false } }).app._countProblemDevices(), 2);
    assert.equal(makeProblemApp({ ...base, config: { alarmIncludesUnavailable: false } }).app._countProblemDevices(), 2);
    assert.equal(makeProblemApp({
      ...base,
      config: { alarmIncludesUnavailable: false, alarmIncludesLowBattery: false },
    }).app._countProblemDevices(), 1);
  });

  test('a device that is paused or not monitored does not count (unavailable, low battery)', () => {
    const rules = [
      { matchType: 'id', matchValue: 'paused', pausedUntil: '2099-01-01T00:00' },
      { matchType: 'id', matchValue: 'off', excludeAll: true },
    ];
    const { app } = makeProblemApp({ unavailable: ['paused', 'off', 'ok'], lowBattery: ['paused', 'off', 'ok2'], rules });
    assert.equal(app._countProblemDevices(), 2, 'only the two devices that are being monitored');
  });

  test('every update of the virtual device carries the total, whichever count triggered it', async () => {
    const { app } = makeProblemApp({ notReporting: ['a'], unavailable: ['a', 'b'] });
    const received = [];
    app.homey.drivers = { getDriver: () => ({ getDevices: () => [{ updateCounts: async (counts) => received.push(counts) }] }) };
    // makeApp() swaps _updateWatchdogDevice for a recorder - this test is about the real one
    const realUpdate = DeviceWatchdogApp.prototype._updateWatchdogDevice;
    await realUpdate.call(app, { unavailableCount: 2 });
    await realUpdate.call(app, { lowBatteryCount: 0 });
    assert.deepEqual(received, [
      { unavailableCount: 2, problemCount: 2, latestProblemName: undefined },
      { lowBatteryCount: 0, problemCount: 2, latestProblemName: undefined },
    ], 'no names known yet: the name is left untouched (undefined), never replaced by an id');
  });
});

describe('"Latest problem device" on the virtual device', () => {
  // Forum request (Drako74/Andy): show the name of the most recent failed device on the virtual device.
  function makeLatestApp({
    names = {}, notReporting = [], unavailable = [], lowBattery = [], since = {}, config = {},
  } = {}) {
    const ctx = makeApp(config);
    const { app } = ctx;
    app.lastScan = { notReporting, lowBattery: [], all: [] };
    app._confirmedUnavailable = new Set(unavailable);
    app.flagState = { notReporting, lowBattery, lowBatteryConfirmed: lowBattery };
    app.problemSince = {
      notReporting: {}, unavailable: {}, lowBattery: {}, ...since,
    };
    app._deviceNames = new Map(Object.entries(names));
    return ctx;
  }

  test('is null when nothing is wrong', () => {
    const { app } = makeLatestApp({ names: { a: 'Alpha' } });
    assert.equal(app._latestProblemDeviceName(), null);
  });

  test('picks the device whose problem started most recently, across all three kinds', () => {
    const { app } = makeLatestApp({
      names: { a: 'Alpha', b: 'Bravo', c: 'Charlie' },
      notReporting: ['a'],
      unavailable: ['b'],
      lowBattery: ['c'],
      since: { notReporting: { a: 1000 }, unavailable: { b: 3000 }, lowBattery: { c: 2000 } },
    });
    assert.equal(app._latestProblemDeviceName(), 'Bravo');
  });

  test('a device with two problems counts from when its first one started', () => {
    // Alpha has been broken since 1000 (and not reporting too since 5000, just a consequence);
    // Bravo only broke at 3000 - Bravo is the latest failure.
    const { app } = makeLatestApp({
      names: { a: 'Alpha', b: 'Bravo' },
      notReporting: ['a'],
      unavailable: ['a', 'b'],
      since: { notReporting: { a: 5000 }, unavailable: { a: 1000, b: 3000 } },
    });
    assert.equal(app._latestProblemDeviceName(), 'Bravo');
  });

  test('a tie goes to the name that sorts first', () => {
    const { app } = makeLatestApp({
      names: { a: 'Zulu', b: 'Alpha' },
      unavailable: ['a', 'b'],
      since: { unavailable: { a: 1000, b: 1000 } },
    });
    assert.equal(app._latestProblemDeviceName(), 'Alpha');
  });

  test('follows the three "Virtual device alarm" switches, like the total', () => {
    const base = {
      names: { a: 'Alpha', b: 'Bravo' },
      notReporting: ['a'],
      unavailable: ['b'],
      since: { notReporting: { a: 1000 }, unavailable: { b: 3000 } },
    };
    assert.equal(makeLatestApp(base).app._latestProblemDeviceName(), 'Bravo');
    assert.equal(makeLatestApp({ ...base, config: { alarmIncludesUnavailable: false } }).app._latestProblemDeviceName(), 'Alpha');
    assert.equal(makeLatestApp({
      ...base,
      config: { alarmIncludesUnavailable: false, alarmIncludesNotReporting: false },
    }).app._latestProblemDeviceName(), null);
  });

  test('the name goes away again when the device is fine, and falls back to the next newest', () => {
    const { app } = makeLatestApp({
      names: { a: 'Alpha', b: 'Bravo' },
      unavailable: ['a', 'b'],
      since: { unavailable: { a: 1000, b: 3000 } },
    });
    assert.equal(app._latestProblemDeviceName(), 'Bravo');
    app._confirmedUnavailable.delete('b');
    assert.equal(app._latestProblemDeviceName(), 'Alpha');
    app._confirmedUnavailable.delete('a');
    assert.equal(app._latestProblemDeviceName(), null);
  });

  test('a problem without a "since" record yet counts as just found', () => {
    const { app } = makeLatestApp({
      names: { a: 'Alpha', b: 'Bravo' },
      notReporting: ['a'],
      unavailable: ['b'],
      since: { unavailable: { b: 1000 } },
    });
    assert.equal(app._latestProblemDeviceName(), 'Alpha');
  });

  test('is undefined (leave the shown name alone) while problems exist but no name is known yet', () => {
    const { app } = makeLatestApp({ unavailable: ['a'] });
    assert.equal(app._latestProblemDeviceName(), undefined);
  });

  test('a device without a known name is skipped in favour of one that has a name', () => {
    const { app } = makeLatestApp({
      names: { b: 'Bravo' },
      unavailable: ['a', 'b'],
      since: { unavailable: { a: 9000, b: 1000 } },
    });
    assert.equal(app._latestProblemDeviceName(), 'Bravo');
  });

  test('names are remembered from realtime updates, so a renamed device shows its new name', () => {
    const { app } = makeLatestApp({ unavailable: ['a'] });
    app._handleDeviceUpdate({ id: 'a', name: 'Old name', available: false });
    assert.equal(app._latestProblemDeviceName(), 'Old name');
    app._handleDeviceUpdate({ id: 'a', name: 'New name', available: false });
    assert.equal(app._latestProblemDeviceName(), 'New name');
  });

  test('every update of the virtual device carries the name', async () => {
    const { app } = makeLatestApp({
      names: { a: 'Alpha' },
      unavailable: ['a'],
      since: { unavailable: { a: 1000 } },
    });
    const received = [];
    app.homey.drivers = { getDriver: () => ({ getDevices: () => [{ updateCounts: async (counts) => received.push(counts) }] }) };
    await DeviceWatchdogApp.prototype._updateWatchdogDevice.call(app, { unavailableCount: 1 });
    assert.deepEqual(received, [{ unavailableCount: 1, problemCount: 1, latestProblemName: 'Alpha' }]);
  });
});

describe('pausing a device from a Flow', () => {
  // A homey.flow that records the run listener of every card, so the real card wiring is tested.
  function flowStub() {
    const listeners = {};
    const chain = (id) => new Proxy({}, {
      get: (_target, prop) => {
        if (prop === 'registerRunListener') {
          return (fn) => {
            listeners[id] = fn;
            return chain(id);
          };
        }
        return () => chain(id);
      },
    });
    return { listeners, flow: { getTriggerCard: chain, getConditionCard: chain, getActionCard: chain } };
  }

  function makePauseApp(existingPause = null) {
    const ctx = makeApp();
    const { app } = ctx;
    const lines = [];
    const saved = [];
    app.log = (...args) => lines.push(args.join(' '));
    app._ensureApi = async () => {};
    app.api = { devices: { getDevice: async () => ({ name: 'Hi-Fi' }) } };
    if (existingPause) {
      app.rules = [{ matchType: 'id', matchValue: 'dev', pausedUntil: existingPause }];
      app._ruleIndex = scanner.buildRuleIndex(app.rules);
    }
    app.saveConfig = async ({ rules }) => {
      saved.push(rules);
      app.rules = rules;
      app._ruleIndex = scanner.buildRuleIndex(rules);
    };
    const stub = flowStub();
    app.homey.flow = stub.flow;
    app._registerFlowCards();
    return {
      ...ctx, app, lines, saved, cards: stub.listeners,
    };
  }

  // Regression (forum report): a "Format date" card produced "yyyy/MM/dd HH:mm" and the pause card
  // silently paused nothing - not even a log line showed what had happened.
  test('reads a date with slashes, as a "Format date" card writes it', async () => {
    const { cards, saved, lines } = makePauseApp();
    await cards.pause_device_variable({ device: { id: 'dev' }, date: '2026/11/20 02:11', rescanNow: false });
    assert.equal(saved.length, 1);
    assert.equal(saved[0][0].pausedUntil, '2026-11-20T02:11');
    assert.ok(lines.some((l) => l === 'Pause gesetzt: Hi-Fi bis 2026-11-20T02:11'), lines.join('\n'));
  });

  test('a date it cannot read changes nothing - the existing pause stays - and says so in the log', async () => {
    const {
      app, cards, saved, lines,
    } = makePauseApp('2026-11-25T08:00');
    await cards.pause_device_variable({ device: { id: 'dev' }, date: 'tomorrow', rescanNow: false });
    assert.equal(saved.length, 0);
    assert.equal(app.rules[0].pausedUntil, '2026-11-25T08:00');
    assert.ok(lines.some((l) => l.startsWith('Pause für Hi-Fi: Datum "tomorrow" nicht lesbar')), lines.join('\n'));
  });

  test('an empty date still clears the pause (an empty token), and logs it', async () => {
    const { app, cards, lines } = makePauseApp('2026-11-25T08:00');
    await cards.pause_device_variable({ device: { id: 'dev' }, date: '', rescanNow: false });
    assert.equal(app.rules[0].pausedUntil, null);
    assert.ok(lines.includes('Pause aufgehoben: Hi-Fi'), lines.join('\n'));
  });

  test('"Pause device until resumed" pauses with no end date until "Resume device" runs', async () => {
    const ctx = makePauseApp();
    const { app, cards, lines } = ctx;
    await cards.pause_device_indefinite({ device: { id: 'dev' }, rescanNow: false });
    assert.equal(app.rules[0].pausedUntil, '9999-12-31');
    assert.ok(lines.includes('Pause gesetzt: Hi-Fi bis zur Fortsetzung'), lines.join('\n'));
    assert.equal(app._isMonitored('dev'), false);

    ctx.advance(5 * 365 * 24 * HOUR);
    assert.equal(app._isMonitored('dev'), false, 'no date to wait for');

    await cards.resume_device({ device: { id: 'dev' } });
    assert.equal(app.rules[0].pausedUntil, null);
    assert.equal(app._isMonitored('dev'), true);
  });
});

describe('"value hasn\'t changed" trigger (value watchers)', () => {
  const FIFTEEN = 15 * MINUTE;

  // A weather station whose temperature last changed `agoMs` before the fake "now" (BASE).
  const weatherStation = (agoMs, extra = {}) => ({
    id: 'ws',
    name: 'Weather station',
    zone: 'z1',
    capabilitiesObj: {
      measure_temperature: {
        title: 'Temperature', value: 21.5, units: '°C', lastUpdated: new Date(BASE - agoMs).toISOString(),
      },
    },
    ...extra,
  });

  function makeWatchApp({ agoMs = 5 * MINUTE, flows } = {}) {
    const ctx = makeApp();
    const fired = [];
    ctx.devices = { ws: weatherStation(agoMs) };
    ctx.flows = flows || [{
      device: { id: 'ws', name: 'Weather station' }, capability: { id: 'measure_temperature' }, amount: 15, unit: 'minutes',
    }];
    ctx.fired = fired;
    ctx.app._zoneMap = { z1: 'Garden' };
    ctx.app._ensureApi = async () => {};
    // What homey-api's in-memory cache would hand out: a copy that is only refreshed by the
    // periodic scan. getDevice() returns it unless the caller passes `$cache: false`.
    ctx.cachedCopies = {};
    ctx.app.api = {
      devices: {
        getDevice: async ({ id, $cache }) => {
          if (!ctx.devices[id]) throw new Error('gone');
          if ($cache !== false && ctx.cachedCopies[id]) return ctx.cachedCopies[id];
          return ctx.devices[id];
        },
      },
    };
    ctx.app._triggerValueUnchanged = {
      getArgumentValues: async () => ctx.flows,
      trigger: async (tokens, state) => {
        fired.push({ tokens, state });
      },
    };
    ctx.key = `ws|measure_temperature|${FIFTEEN}`;
    // Homey's realtime event for "the temperature changed now"
    ctx.changeValue = (value = 22) => {
      const now = ctx.nowMs();
      ctx.devices.ws = weatherStation(0);
      ctx.devices.ws.capabilitiesObj.measure_temperature.value = value;
      ctx.devices.ws.capabilitiesObj.measure_temperature.lastUpdated = new Date(now).toISOString();
      ctx.app._onWatchedDeviceUpdate(ctx.devices.ws);
    };
    ctx.tick = async (ms, steps = 1) => {
      for (let i = 0; i < steps; i += 1) {
        ctx.advance(ms / steps);
        await flush();
        await flush();
      }
    };
    return ctx;
  }

  test('fires once when the value has been frozen for the whole duration, with useful tokens', async () => {
    const ctx = makeWatchApp({ agoMs: 5 * MINUTE });
    await ctx.app._syncValueWatchers();
    assert.equal(ctx.fired.length, 0, 'not frozen long enough yet');

    await ctx.tick(10 * MINUTE + SECOND);
    assert.equal(ctx.fired.length, 1);
    const { tokens, state } = ctx.fired[0];
    assert.deepEqual(state, { deviceId: 'ws', capabilityId: 'measure_temperature', durationMs: FIFTEEN });
    assert.equal(tokens.device, 'Weather station');
    assert.equal(tokens.zone, 'Garden');
    assert.equal(tokens.capability, 'Temperature');
    assert.equal(tokens.value, '21.5 °C');
    assert.equal(tokens.unchanged_for, '15 min');
    assert.match(tokens.last_changed, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  });

  test('logs which value it judged frozen, since when and for how long (diagnostic reports)', async () => {
    const ctx = makeWatchApp({ agoMs: 20 * MINUTE });
    const lines = [];
    ctx.app.log = (...args) => lines.push(args.join(' '));
    await ctx.app._syncValueWatchers();
    await flush();
    assert.ok(lines.some((l) => l.startsWith('Wert-Überwachung gestartet: ws / measure_temperature / 15 min')), lines.join('\n'));
    const fired = lines.find((l) => l.startsWith('Wert-Überwachung löst aus'));
    assert.ok(fired, lines.join('\n'));
    assert.match(fired, /Weather station \/ measure_temperature = 21\.5 °C/);
    assert.match(fired, /unverändert seit \d{4}-\d{2}-\d{2} \d{2}:\d{2} \(20 min\), Fenster 15 min/);
  });

  test('announces a freeze only once, however long it lasts', async () => {
    const ctx = makeWatchApp({ agoMs: 5 * MINUTE });
    await ctx.app._syncValueWatchers();
    await ctx.tick(3 * HOUR, 36);
    assert.equal(ctx.fired.length, 1);
  });

  test('a value that changes before the window is over never fires', async () => {
    const ctx = makeWatchApp({ agoMs: 5 * MINUTE });
    await ctx.app._syncValueWatchers();
    await ctx.tick(4 * MINUTE);
    ctx.changeValue();
    await ctx.tick(11 * MINUTE); // the original deadline has passed, the new one has not
    assert.equal(ctx.fired.length, 0);
    await ctx.tick(5 * MINUTE);
    assert.equal(ctx.fired.length, 1, 'frozen for 15 minutes after the last change');
  });

  test('after the value changes again, the next freeze is announced again', async () => {
    const ctx = makeWatchApp({ agoMs: 20 * MINUTE });
    await ctx.app._syncValueWatchers();
    await flush();
    assert.equal(ctx.fired.length, 1, 'already frozen when the Flow was saved');

    ctx.changeValue();
    await ctx.tick(16 * MINUTE, 2);
    assert.equal(ctx.fired.length, 2);
  });

  test('a restart does not announce the same freeze again', async () => {
    const ctx = makeWatchApp({ agoMs: 20 * MINUTE });
    ctx.app._valueWatchFired[ctx.key] = BASE - 20 * MINUTE;
    await ctx.app._syncValueWatchers();
    await flush();
    assert.equal(ctx.fired.length, 0);
  });

  test('the announced freeze is remembered across restarts (persisted)', async () => {
    const ctx = makeWatchApp({ agoMs: 20 * MINUTE });
    await ctx.app._syncValueWatchers();
    await flush();
    const saved = ctx.calls.settings.filter(([key]) => key === 'valueWatchFired').pop();
    assert.deepEqual(saved[1], { [ctx.key]: BASE - 20 * MINUTE });
  });

  test('stays silent while Watchdog is paused, then announces a freeze that is still there', async () => {
    const ctx = makeWatchApp({ agoMs: 20 * MINUTE });
    ctx.app.config.globalPausedUntilMs = BASE + 10 * MINUTE;
    await ctx.app._syncValueWatchers();
    await ctx.tick(9 * MINUTE, 9);
    assert.equal(ctx.fired.length, 0);
    await ctx.tick(7 * MINUTE, 7); // it looks again every 5 minutes while paused
    assert.equal(ctx.fired.length, 1);
  });

  test('a paused device is only looked at every few minutes, not every minute', async () => {
    const ctx = makeWatchApp({ agoMs: 20 * MINUTE });
    ctx.app.config.globalPausedUntilMs = BASE + 6 * HOUR;
    let reads = 0;
    const read = ctx.app.api.devices.getDevice;
    ctx.app.api.devices.getDevice = async (opts) => {
      reads += 1;
      return read(opts);
    };
    await ctx.app._syncValueWatchers();
    await ctx.tick(HOUR, 60);
    assert.ok(reads <= 14, `expected about one read per 5 minutes, got ${reads}`);
  });

  // Regression (found live on the first test build): once realtime-connected, getDevice()
  // hands out homey-api's cached copy, whose "last changed" times only move when a scan runs.
  // With a 15 minute window and a 60 minute scan that reported values changing every few
  // seconds as "frozen".
  test('never trusts the cached copy of a device - a value that is changing is not "frozen"', async () => {
    const ctx = makeWatchApp({ agoMs: 30 * SECOND });
    ctx.cachedCopies.ws = weatherStation(45 * MINUTE); // what the stale cache still says
    await ctx.app._syncValueWatchers();
    await flush();
    assert.equal(ctx.fired.length, 0, 'the fresh read shows a change 30 s ago');
    await ctx.tick(14 * MINUTE, 14);
    assert.equal(ctx.fired.length, 0, 'still inside the window that started with the last real change');
    await ctx.tick(2 * MINUTE, 2);
    assert.equal(ctx.fired.length, 1, 'frozen for real once the whole window has passed');
  });

  test('a stale realtime copy of the device never pulls the deadline forward', async () => {
    const ctx = makeWatchApp({ agoMs: 2 * MINUTE });
    await ctx.app._syncValueWatchers();
    const watcher = ctx.app._valueWatchers.get(ctx.key);
    const before = watcher.lastChangedMs;
    ctx.app._onWatchedDeviceUpdate(weatherStation(40 * MINUTE)); // an old snapshot of the same device
    assert.equal(watcher.lastChangedMs, before);
    await ctx.tick(10 * MINUTE, 10);
    assert.equal(ctx.fired.length, 0, 'still inside the 15 minute window after the last real change');
  });

  test('a device that is excluded stays silent too', async () => {
    const ctx = makeWatchApp({ agoMs: 20 * MINUTE });
    ctx.app.rules = [{
      id: 'r', matchType: 'id', matchValue: 'ws', excludeAll: true,
    }];
    ctx.app._ruleIndex = scanner.buildRuleIndex(ctx.app.rules);
    await ctx.app._syncValueWatchers();
    await ctx.tick(30 * MINUTE, 30);
    assert.equal(ctx.fired.length, 0);
  });

  test('removing the Flow disarms the watcher and forgets its mark', async () => {
    const ctx = makeWatchApp({ agoMs: 5 * MINUTE });
    await ctx.app._syncValueWatchers();
    assert.equal(ctx.app._valueWatchers.size, 1);
    ctx.app._valueWatchFired[ctx.key] = 1;

    ctx.flows = [];
    await ctx.app._syncValueWatchers();
    assert.equal(ctx.app._valueWatchers.size, 0);
    assert.deepEqual(ctx.app._valueWatchFired, {});
    await ctx.tick(30 * MINUTE, 6);
    assert.equal(ctx.fired.length, 0);
  });

  test('two Flows with the same device, value and duration share one watcher and one trigger', async () => {
    const flow = {
      device: { id: 'ws' }, capability: { id: 'measure_temperature' }, amount: 15, unit: 'minutes',
    };
    const ctx = makeWatchApp({ agoMs: 20 * MINUTE, flows: [flow, { ...flow }] });
    await ctx.app._syncValueWatchers();
    await flush();
    assert.equal(ctx.app._valueWatchers.size, 1);
    assert.equal(ctx.fired.length, 1);
  });

  test('a different duration on the same value is a separate watch', async () => {
    const ctx = makeWatchApp({
      agoMs: 20 * MINUTE,
      flows: [
        {
          device: { id: 'ws' }, capability: { id: 'measure_temperature' }, amount: 15, unit: 'minutes',
        },
        {
          device: { id: 'ws' }, capability: { id: 'measure_temperature' }, amount: 1, unit: 'hours',
        },
      ],
    });
    await ctx.app._syncValueWatchers();
    await flush();
    assert.equal(ctx.app._valueWatchers.size, 2);
    assert.equal(ctx.fired.length, 1, 'only the 15 minute one is frozen long enough');
    await ctx.tick(45 * MINUTE, 3);
    assert.equal(ctx.fired.length, 2);
  });

  test('a device or value that cannot be read never fires, it is retried later', async () => {
    const ctx = makeWatchApp({ agoMs: 20 * MINUTE });
    delete ctx.devices.ws;
    await ctx.app._syncValueWatchers();
    await ctx.tick(30 * MINUTE, 3);
    assert.equal(ctx.fired.length, 0);
    assert.equal(ctx.app._valueWatchers.size, 1, 'the watcher is kept and keeps retrying');

    ctx.devices.ws = weatherStation(20 * MINUTE);
    await ctx.tick(15 * MINUTE, 2);
    assert.equal(ctx.fired.length, 1);
  });

  test('a Flow without a value picked yet is ignored', async () => {
    const ctx = makeWatchApp({ flows: [{ device: { id: 'ws' }, amount: 15, unit: 'minutes' }] });
    await ctx.app._syncValueWatchers();
    assert.equal(ctx.app._valueWatchers.size, 0);
  });

  test('realtime updates of other devices or other values do not disturb a watcher', async () => {
    const ctx = makeWatchApp({ agoMs: 5 * MINUTE });
    await ctx.app._syncValueWatchers();
    const before = ctx.timers.filter((t) => !t.cancelled && !t.done).length;
    ctx.app._onWatchedDeviceUpdate({ id: 'other', capabilitiesObj: { measure_temperature: { lastUpdated: new Date(BASE).toISOString() } } });
    ctx.app._onWatchedDeviceUpdate(weatherStation(5 * MINUTE)); // same last-changed time
    assert.equal(ctx.timers.filter((t) => !t.cancelled && !t.done).length, before);
    await ctx.tick(11 * MINUTE);
    assert.equal(ctx.fired.length, 1);
  });

  test('autocomplete offers the values of the chosen device', async () => {
    const ctx = makeWatchApp();
    const choices = await ctx.app._capabilityAutocomplete('', { device: { id: 'ws' } });
    assert.deepEqual(choices.map((c) => c.id), ['measure_temperature']);
    assert.deepEqual(await ctx.app._capabilityAutocomplete('', {}), []);
  });
});

describe('flagged state across a pause (_fireEdgeTriggers)', () => {
  const entry = (id, name) => ({
    id, name, zone: null, lastUpdated: '2026-01-01 10:00', battery: null, status: 'NOK',
  });
  const scan = ({
    all = [], notReporting = [], lowBattery = [], excluded = [],
  }) => ({
    all, notReporting, lowBattery, excluded, generatedAt: new Date().toISOString(),
  });

  function appWithFlagged() {
    const ctx = makeApp();
    ctx.app.flagState = { notReporting: ['a'], lowBattery: [], lowBatteryConfirmed: [] };
    ctx.app.problemSince.notReporting.a = BASE - HOUR;
    ctx.app._notifyTimeline = (text, category) => ctx.timeline.push(`${category}: ${text}`);
    return ctx;
  }

  test('a device that is only paused keeps its flagged state, with no recovery reported', async () => {
    const { app, timeline, calls } = appWithFlagged();

    await app._fireEdgeTriggers(scan({ excluded: [{ id: 'a', name: 'A', reason: 'paused' }] }));

    assert.deepEqual(app.flagState.notReporting, ['a']);
    assert.ok('a' in app.problemSince.notReporting, '"since" is kept');
    assert.deepEqual(timeline, []);
    assert.deepEqual(calls.events, []);
  });

  test('after the pause the same still-flagged device is NOT announced as newly found again', async () => {
    const { app, timeline, calls } = appWithFlagged();
    await app._fireEdgeTriggers(scan({ excluded: [{ id: 'a', name: 'A', reason: 'paused' }] }));

    const a = entry('a', 'A');
    await app._fireEdgeTriggers(scan({ all: [a], notReporting: [a] }));

    assert.deepEqual(timeline, []);
    assert.deepEqual(calls.events, []);
    assert.deepEqual(app.flagState.notReporting, ['a']);
  });

  test('a device that healed during the pause is reported as reporting again afterwards', async () => {
    const { app, timeline, calls } = appWithFlagged();
    await app._fireEdgeTriggers(scan({ excluded: [{ id: 'a', name: 'A', reason: 'paused' }] }));

    const healed = { ...entry('a', 'A'), status: 'OK' };
    await app._fireEdgeTriggers(scan({ all: [healed] }));

    assert.equal(timeline.length, 1);
    assert.ok(timeline[0].startsWith('notReporting: '));
    assert.deepEqual(calls.events, [['notReportingRecovered', 'A']]);
    assert.deepEqual(app.flagState.notReporting, []);
  });

  test('a device excluded outright ("monitored" off) still drops out of the flagged state', async () => {
    const { app } = appWithFlagged();
    await app._fireEdgeTriggers(scan({ excluded: [{ id: 'a', name: 'A', reason: 'excludeAll' }] }));
    assert.deepEqual(app.flagState.notReporting, []);
  });

  test('a device that is new while another is paused is still announced', async () => {
    const { app, timeline } = appWithFlagged();
    const b = entry('b', 'B');
    await app._fireEdgeTriggers(scan({
      all: [b], notReporting: [b], excluded: [{ id: 'a', name: 'A', reason: 'paused' }],
    }));
    assert.equal(timeline.length, 1);
    assert.deepEqual(app.flagState.notReporting.sort(), ['a', 'b']);
  });

  test('the virtual device counts confirmed low batteries without the paused ones', async () => {
    const { app, calls } = appWithFlagged();
    app.flagState = { notReporting: [], lowBattery: ['b', 'c'], lowBatteryConfirmed: ['b', 'c'] };

    await app._fireEdgeTriggers(scan({ excluded: [{ id: 'b', name: 'B', reason: 'paused' }, { id: 'c', name: 'C', reason: 'paused' }] }));
    assert.deepEqual(calls.watchdogDevice.pop(), { lowBatteryCount: 0 });

    app.flagState = { notReporting: [], lowBattery: ['b', 'c'], lowBatteryConfirmed: ['b', 'c'] };
    const c = { ...entry('c', 'C'), battery: '10%' };
    await app._fireEdgeTriggers(scan({ all: [c], lowBattery: [c], excluded: [{ id: 'b', name: 'B', reason: 'paused' }] }));
    assert.deepEqual(calls.watchdogDevice.pop(), { lowBatteryCount: 1 });
  });
});

describe('"Ignore not reporting" (excludeFromNotReporting)', () => {
  const entry = (id, name) => ({
    id, name, zone: null, lastUpdated: '2026-01-01 10:00', battery: null, status: 'NOK',
  });
  const scan = ({ all = [], notReporting = [] }) => ({
    all, notReporting, lowBattery: [], excluded: [], generatedAt: new Date().toISOString(),
  });

  function appWithIgnored() {
    const ctx = makeApp();
    ctx.app.rules = [{
      id: 'r1', matchType: 'id', matchValue: 'quiet', excludeFromNotReporting: true,
    }];
    ctx.app._ruleIndex = scanner.buildRuleIndex(ctx.app.rules);
    ctx.app._notifyTimeline = (text, category) => ctx.timeline.push(`${category}: ${text}`);
    ctx.perDevice = [];
    ctx.summaries = [];
    ctx.app._triggerNotReporting = {
      trigger: async (tokens, state) => {
        ctx.perDevice.push(state.deviceId);
      },
    };
    ctx.app._triggerNotReportingSummary = {
      trigger: async (tokens) => {
        ctx.summaries.push(tokens);
      },
    };
    ctx.app._triggerReportingAgainSummary = {
      trigger: async (tokens) => {
        ctx.summaries.push(tokens);
      },
    };
    return ctx;
  }

  test('an ignored device still fires its own per-device trigger, but not the log, summary or timeline', async () => {
    const {
      app, timeline, calls, perDevice, summaries,
    } = appWithIgnored();
    const quiet = entry('quiet', 'PSU');
    const loud = entry('loud', 'Sensor');

    await app._fireEdgeTriggers(scan({ all: [quiet, loud], notReporting: [quiet, loud] }));

    assert.deepEqual(perDevice, ['quiet', 'loud']);
    assert.deepEqual(calls.events, [['notReporting', 'Sensor']]);
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0].count, 1);
    assert.equal(timeline.length, 1);
    assert.ok(!timeline[0].includes('PSU'));
    assert.deepEqual(app.flagState.notReporting, ['quiet', 'loud'], 'the flag itself is still tracked');
  });

  test('an ignored device recovering is not logged or announced either', async () => {
    const {
      app, timeline, calls, summaries,
    } = appWithIgnored();
    app.flagState = { notReporting: ['quiet'], lowBattery: [], lowBatteryConfirmed: [] };

    await app._fireEdgeTriggers(scan({ all: [{ ...entry('quiet', 'PSU'), status: 'OK' }] }));

    assert.deepEqual(calls.events, []);
    assert.deepEqual(summaries, []);
    assert.deepEqual(timeline, []);
    assert.deepEqual(app.flagState.notReporting, []);
  });

  test('aggregate counts leave an ignored device out, while the raw scan list keeps it', () => {
    const { app } = appWithIgnored();
    app.lastScan = { notReporting: ['quiet', 'loud'], lowBattery: [], all: [] };

    assert.deepEqual(app._countedNotReportingIds(), ['loud']);
    assert.deepEqual([...app._problemDevices().keys()], ['loud']);
    assert.equal(app._isExcludedFromNotReporting('quiet'), true);
    assert.equal(app._isExcludedFromNotReporting('loud'), false);
  });
});

describe('"Watch alarms" (alarmCapabilities)', () => {
  const entry = (id, name, alarms) => ({
    id, name, zone: null, lastUpdated: '2026-01-01 10:00', battery: null, status: 'OK', ...(alarms ? { alarms } : {}),
  });
  const water = [{ id: 'alarm_water', title: 'Water alarm' }];
  const scan = ({ all = [], alarm = [] }) => ({
    all, notReporting: [], lowBattery: [], alarm, excluded: [], generatedAt: new Date().toISOString(),
  });

  function appWithWatched() {
    const ctx = makeApp({ alarmWatchEnabled: true });
    ctx.app.rules = [{
      id: 'r1', matchType: 'id', matchValue: 'leak', alarmCapabilities: ['alarm_water'],
    }];
    ctx.app._ruleIndex = scanner.buildRuleIndex(ctx.app.rules);
    ctx.app._notifyTimeline = (text, category) => ctx.timeline.push(`${category}: ${text}`);
    ctx.summaries = [];
    ctx.app._triggerAlarmSummary = {
      trigger: async (tokens) => {
        ctx.summaries.push(['alarm', tokens]);
      },
    };
    ctx.perDevice = [];
    ctx.app._triggerAlarmActive = {
      trigger: async (tokens, state) => {
        ctx.perDevice.push([state.deviceId, tokens.alarms]);
      },
    };
    ctx.app._triggerAlarmClearedSummary = {
      trigger: async (tokens) => {
        ctx.summaries.push(['cleared', tokens]);
      },
    };
    return ctx;
  }

  test('a newly active alarm is logged and announced once, with the alarm name', async () => {
    const {
      app, timeline, calls, summaries, perDevice,
    } = appWithWatched();
    const leak = entry('leak', 'Basement', water);

    await app._fireEdgeTriggers(scan({ all: [leak], alarm: [leak] }));
    assert.deepEqual(perDevice, [['leak', 'Water alarm']]);
    assert.deepEqual(calls.events, [['alarm', 'Basement']]);
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0][1].count, 1);
    assert.match(summaries[0][1].devices, /Basement \(Water alarm\)/);
    assert.equal(timeline.length, 1);
    assert.deepEqual(app.flagState.alarm, ['leak']);
    assert.ok('leak' in app.problemSince.alarm);

    // Still active on the next scan: nothing new.
    await app._fireEdgeTriggers(scan({ all: [leak], alarm: [leak] }));
    assert.equal(summaries.length, 1);
  });

  test('a cleared alarm is logged and announced as cleared', async () => {
    const { app, calls, summaries } = appWithWatched();
    app.flagState = {
      notReporting: [], lowBattery: [], lowBatteryConfirmed: [], alarm: ['leak'],
    };
    app.problemSince.alarm = { leak: Date.now() - 1000 };

    await app._fireEdgeTriggers(scan({ all: [entry('leak', 'Basement')] }));
    assert.deepEqual(calls.events, [['alarmCleared', 'Basement']]);
    assert.deepEqual(summaries.map((x) => x[0]), ['cleared']);
    assert.deepEqual(app.flagState.alarm, []);
    assert.ok(!('leak' in app.problemSince.alarm));
  });

  test('unticking every alarm of a flagged device drops it silently, without a "cleared" report', async () => {
    const { app, calls, summaries } = appWithWatched();
    app.rules = [{
      id: 'r1', matchType: 'id', matchValue: 'leak', alarmCapabilities: [],
    }];
    app._ruleIndex = scanner.buildRuleIndex(app.rules);
    app.flagState = {
      notReporting: [], lowBattery: [], lowBatteryConfirmed: [], alarm: ['leak'],
    };
    app.problemSince.alarm = { leak: Date.now() - 1000 };

    await app._fireEdgeTriggers(scan({ all: [entry('leak', 'Basement')] }));
    assert.deepEqual(calls.events, []);
    assert.deepEqual(summaries, []);
    assert.deepEqual(app.flagState.alarm, []);
    assert.ok(!('leak' in app.problemSince.alarm));
  });

  test('master switch off: nothing counts, and the flagged device drops out without a "cleared" report', async () => {
    const { app, calls, summaries } = appWithWatched();
    app.config.alarmWatchEnabled = false;
    app.lastScan = {
      all: [entry('leak', 'Basement', water)], notReporting: [], lowBattery: [], alarm: ['leak'],
    };
    assert.deepEqual(app._alarmIds(), []);
    assert.ok(!app._problemDevices().has('leak'));

    app.flagState = {
      notReporting: [], lowBattery: [], lowBatteryConfirmed: [], alarm: ['leak'],
    };
    await app._fireEdgeTriggers(scan({ all: [entry('leak', 'Basement')] }));
    assert.deepEqual(calls.events, []);
    assert.deepEqual(summaries, []);
    assert.deepEqual(app.flagState.alarm, []);
  });

  test('an old flagState/problemSince without the alarm key does not break the scan', async () => {
    const { app } = appWithWatched();
    delete app.problemSince.alarm;
    const leak = entry('leak', 'Basement', water);
    await app._fireEdgeTriggers(scan({ all: [leak], alarm: [leak] }));
    assert.deepEqual(app.flagState.alarm, ['leak']);
  });

  test('_alarmIds counts the device, and drops it as soon as the alarm is unticked', () => {
    const { app } = appWithWatched();
    app.lastScan = {
      all: [entry('leak', 'Basement', water)], notReporting: [], lowBattery: [], alarm: ['leak'],
    };
    assert.deepEqual(app._alarmIds(), ['leak']);
    assert.ok(app._problemDevices().has('leak'));

    app.rules = [{
      id: 'r1', matchType: 'id', matchValue: 'leak', alarmCapabilities: [],
    }];
    app._ruleIndex = scanner.buildRuleIndex(app.rules);
    assert.deepEqual(app._alarmIds(), []);
    assert.ok(!app._problemDevices().has('leak'));
  });
});

describe('memory: warnings and needless loading', () => {
  function appWithApi() {
    const ctx = makeApp();
    const loads = { devices: 0, zones: 0, apps: 0 };
    const devices = {
      d1: {
        id: 'd1', name: 'Door', zone: 'z1', ownerUri: 'homey:app:a.one', capabilities: ['measure_battery'], energyObj: { batteries: ['AA', 'AA'] }, lastSeenAt: 'seen',
      },
      d2: {
        id: 'd2', name: 'Lamp', zone: 'gone', ownerUri: 'homey:manager:vdevice', capabilities: [],
      },
    };
    const apps = { 'a.one': { id: 'a.one', name: 'One' } };
    ctx.app.api = {
      devices: {
        getDevices: async () => {
          loads.devices += 1; return devices;
        },
      },
      zones: {
        getZones: async () => {
          loads.zones += 1; return { z1: { id: 'z1', name: 'Hall', parent: null } };
        },
      },
      apps: {
        getApps: async () => {
          loads.apps += 1; return apps;
        },
      },
    };
    ctx.app._zoneMap = { z1: 'Hall' };
    ctx.app.lastScan = {
      generatedAt: 'now',
      all: [{ id: 'd1', battery: '5%', lastUpdated: 'then' }],
      notReporting: ['d1', 'deleted'],
      lowBattery: ['d1'],
      alarm: [],
    };
    ctx.app._confirmedUnavailable.add('d1').add('d2');
    return {
      ...ctx, loads, devices, apps,
    };
  }

  test('the widget summary keeps its content but loads neither zones nor apps', async () => {
    const { app, loads } = appWithApi();
    app.rules = [{
      id: 'r1', matchType: 'id', matchValue: 'd1', batteryTypeOverride: '2x AA',
    }];
    app._ruleIndex = scanner.buildRuleIndex(app.rules);
    const summary = await app.getWidgetSummary();
    assert.deepEqual(summary.lowBattery, [{
      id: 'd1', name: 'Door', zone: 'Hall', since: null, battery: '5%', batteryValue: null, batteryTypes: ['AA', 'AA'], batteryTypeOverride: '2x AA',
    }]);
    assert.deepEqual(summary.unavailable.map((d) => [d.name, d.zone, d.lastSeenAt]), [['Door', 'Hall', 'seen'], ['Lamp', null, null]]);
    assert.deepEqual(summary.notReporting.map((d) => [d.name, d.zone]), [['deleted', null], ['Door', 'Hall']]);
    assert.equal(loads.zones, 0);
    assert.equal(loads.apps, 0);
  });

  test('app names are loaded once, and again after an hour or for a newly installed app', async () => {
    const {
      app, loads, devices, apps, advance,
    } = appWithApi();
    const ownerOf = (list, id) => list.find((d) => d.id === id).ownerAppName;
    assert.equal(ownerOf(await app.getRawDevices(), 'd1'), 'One');
    assert.equal(ownerOf(await app.getRawDevices(), 'd1'), 'One');
    assert.equal(loads.apps, 1);

    apps['a.two'] = { id: 'a.two', name: 'Two' };
    devices.d3 = {
      id: 'd3', name: 'New', zone: 'z1', ownerUri: 'homey:app:a.two', capabilities: [],
    };
    assert.equal(ownerOf(await app.getRawDevices(), 'd3'), 'Two');
    assert.equal(loads.apps, 2);

    advance(HOUR + 1);
    await app.getRawDevices();
    assert.equal(loads.apps, 3);
  });

  test('a memory warning is logged with the last activity and kept for the next start', () => {
    const { app, advance } = makeApp();
    const stored = {};
    const lines = [];
    let warn;
    app.log = (line) => lines.push(line);
    app.homey.on = (event, fn) => {
      if (event === 'memwarn') warn = fn;
    };
    app.homey.settings = {
      get: (key) => stored[key],
      set: (key, value) => {
        stored[key] = value;
      },
    };
    app._watchMemory();
    assert.deepEqual(lines, []);

    app._noteActivity('Widget');
    app._noteActivity('Widget');
    advance(5 * SECOND);
    warn({ count: 1, limit: 5 });
    assert.match(lines[0], /Warnung 1\/5, Heap \d+\/\d+ MB, extern \d+ MB, .*Widget 2x \(zuletzt vor 5 s\)/);

    app._watchMemory();
    assert.match(lines[1], /Letzte Speicherwarnung vor diesem Start: .*Warnung 1\/5/);
    assert.doesNotThrow(() => warn());
  });
});
