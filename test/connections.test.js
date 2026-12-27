'use strict';

// "Monitored connections" (v1.9.68): switching off a connection silences its devices, new ones
// included, and a device's own switch always beats its connection.

const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

let api;
const realLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === 'homey') return { App: class {} };
  if (request === 'homey-api') return { HomeyAPI: { createAppAPI: async () => api } };
  return realLoad.call(this, request, ...rest);
};
delete require.cache[require.resolve('../app')];
const DeviceWatchdogApp = require('../app');

Module._load = realLoad;

const scanner = require('../lib/scanner');
const { DEFAULT_CONFIG } = require('../lib/defaults');
const { sanitizeRule } = require('../lib/rules');

const STALE = new Date(Date.now() - 100 * 3600 * 1000).toISOString();
const FLAGS = {
  zigbee: ['zigbee', 'energyDevicePropsMigration'], zwave: ['zwave', 'zwaveRoot'], matter: ['matter'], other: ['lowBattery'],
};

// Every device is stale and has a low battery, so a monitored one always shows up as a problem.
function makeDevice(id, connection, extra = {}) {
  return {
    id,
    name: id,
    zone: 'z',
    available: true,
    flags: FLAGS[connection],
    capabilities: ['measure_battery', 'alarm_water'],
    capabilitiesObj: { measure_battery: { value: 1, lastUpdated: STALE }, alarm_water: { value: true, lastUpdated: STALE } },
    ...extra,
  };
}

const rule = (id, fields) => sanitizeRule({
  id: `r-${id}`, matchType: 'id', matchValue: id, label: id, ...fields,
});

const running = [];
// eslint-disable-next-line mocha/no-top-level-hooks
afterEach(() => running.splice(0).forEach((stop) => stop()));

async function startApp({ devices, config = {}, rules = [] }) {
  const listeners = [];
  const fired = [];
  const counts = {};
  const timers = [];
  const settings = { config, rules };
  api = {
    devices: {
      getDevices: async () => ({ ...devices }),
      getDevice: async ({ id }) => devices[id],
      connect: async () => {},
      isConnected: () => true,
      on: (event, fn) => listeners.push(fn),
    },
    zones: { getZones: async () => ({ z: { id: 'z', name: 'Zone' } }) },
    apps: { getApps: async () => ({}) },
  };
  const conditions = {};
  const actions = {};
  const tokensFired = [];
  const card = (kind) => (cardId) => {
    const c = {
      registerRunListener: (fn) => {
        if (kind === 'condition') conditions[cardId] = fn;
        if (kind === 'action') actions[cardId] = fn;
        return c;
      },
      registerArgumentAutocompleteListener: () => c,
      on: () => c,
      getArgumentValues: async () => [],
      trigger: async (tokens, state) => {
        tokensFired.push({ cardId, ...tokens });
        fired.push(`${cardId}:${state ? state.deviceId : tokens.count}`);
      },
    };
    return c;
  };
  const timer = (fn, ms) => {
    // eslint-disable-next-line homey-app/global-timers
    const t = setTimeout(fn, ms);
    timers.push(t);
    return t;
  };
  running.push(() => timers.forEach(clearTimeout));
  const app = new DeviceWatchdogApp();
  app.log = () => {};
  app.error = () => {};
  app.homey = {
    manifest: { id: 'com.rickd.devicewatchdog' },
    on: () => {},
    clock: { getTimezone: () => 'Europe/Zurich' },
    i18n: { getLanguage: () => 'en' },
    setTimeout: timer,
    setInterval: () => ({}),
    clearTimeout,
    clearInterval: () => {},
    settings: {
      get: (key) => settings[key],
      set: (key, value) => {
        settings[key] = JSON.parse(JSON.stringify(value));
      },
    },
    notifications: { createNotification: async () => {} },
    drivers: {
      getDriver: () => ({ getDevices: () => [{ updateCounts: async (c) => Object.assign(counts, c), syncAlarmCapability: async () => {} }] }),
    },
    flow: { getActionCard: card('action'), getTriggerCard: card('trigger'), getConditionCard: card('condition') },
    __: (key) => key,
  };
  await app.onInit();
  const setAvailable = (id, available) => {
    devices[id] = { ...devices[id], available };
    listeners.forEach((fn) => fn(devices[id]));
  };
  return {
    app, settings, fired, counts, conditions, setAvailable, actions, tokensFired,
  };
}

const scanned = (scan) => scan.all.map((d) => d.id).sort();

describe('deviceConnection', () => {
  test('reads the mark Homey puts on the device, everything else is "other"', () => {
    for (const connection of scanner.CONNECTIONS) assert.equal(scanner.deviceConnection({ flags: FLAGS[connection] }), connection);
    assert.equal(scanner.deviceConnection({ flags: [] }), 'other');
    assert.equal(scanner.deviceConnection({}), 'other');
  });
});

describe('who is monitored', () => {
  const reason = (fields, connection, ignored) => scanner.unmonitoredReason(fields ? rule('a', fields) : null, connection, { ignoredConnections: ignored });

  test('nothing switched off: as before, only the device\'s own switch counts', () => {
    assert.equal(reason(null, 'other', []), null);
    assert.equal(reason({ excludeAll: true }, 'other', []), 'excludeAll');
    assert.equal(scanner.unmonitoredReason(null, 'other', {}), null); // config saved by an older version
  });

  test('connection switched off', () => {
    assert.equal(reason(null, 'other', ['other']), 'connection');
    assert.equal(reason(null, 'zigbee', ['other']), null);
    assert.equal(reason({ notReportingHours: 72 }, 'other', ['other']), 'connection', 'own threshold is no exception');
    assert.equal(reason({ monitorAlways: true }, 'other', ['other']), null, 'exception');
    assert.equal(reason({ excludeAll: true }, 'other', ['other']), 'excludeAll', 'switched off by hand stays off');
    assert.equal(reason({ excludeAll: true, monitorAlways: true }, 'other', ['other']), 'excludeAll');
  });

  test('an unknown connection never silences a device', () => {
    assert.equal(reason(null, undefined, ['other']), null);
  });
});

const HAND = {
  id: 'r-hand', matchType: 'id', matchValue: 'hand', label: 'hand', excludeAll: true,
};

describe('in the running app', () => {
  const all = () => ({
    zb: makeDevice('zb', 'zigbee'), zw: makeDevice('zw', 'zwave'), mt: makeDevice('mt', 'matter'), wifi: makeDevice('wifi', 'other'), hand: makeDevice('hand', 'other'),
  });
  test('after the update nothing changes: no stored setting = everything monitored', async () => {
    const { app } = await startApp({ devices: all(), rules: [HAND] });
    assert.deepEqual(app.config.ignoredConnections, []);
    assert.deepEqual(scanned(await app.runScan()), ['mt', 'wifi', 'zb', 'zw']);
  });

  test('switched off, exception, new devices, switched on again', async () => {
    const devices = all();
    const { app, settings } = await startApp({ devices, rules: [HAND, rule('wifi', { notReportingHours: 72 })] });
    await app.saveConfig({ config: { ...app.config, ignoredConnections: ['other'] } });
    assert.deepEqual(settings.config.ignoredConnections, ['other']);
    assert.deepEqual(scanned(await app.runScan()), ['mt', 'zb', 'zw']);

    devices.camera = makeDevice('camera', 'other');
    devices.motion = makeDevice('motion', 'zigbee');
    assert.deepEqual(scanned(await app.runScan()), ['motion', 'mt', 'zb', 'zw']);

    await app.saveConfig({
      rulePatch: {
        upsert: [{
          id: 'r-wifi', matchType: 'id', matchValue: 'wifi', set: { monitorAlways: true },
        }],
      },
    });
    assert.deepEqual(scanned(await app.runScan()), ['motion', 'mt', 'wifi', 'zb', 'zw']);
    assert.equal(app.rules.find((r) => r.matchValue === 'wifi').notReportingHours, 72);

    await app.saveConfig({ config: { ...app.config, ignoredConnections: [] } });
    assert.deepEqual(scanned(await app.runScan()), ['camera', 'motion', 'mt', 'wifi', 'zb', 'zw']);
  });

  test('a paused device stays paused, and an exception can be paused', async () => {
    const { app } = await startApp({
      devices: all(), config: { ignoredConnections: ['other'] }, rules: [rule('zb', { pausedUntil: '2099-01-01' }), rule('wifi', { monitorAlways: true })],
    });
    assert.deepEqual(scanned(await app.runScan()), ['mt', 'wifi', 'zw']);
    await app.pauseDevice('wifi', '2099-01-01');
    assert.deepEqual(scanned(await app.runScan()), ['mt', 'zw']);
    await app.pauseDevice('wifi', null);
    assert.deepEqual(scanned(await app.runScan()), ['mt', 'wifi', 'zw']);
  });

  test('live outage: silent for a switched-off connection, reported for an exception and others', async () => {
    const {
      app, fired, counts, conditions, setAvailable,
    } = await startApp({
      devices: { ...all(), nas: makeDevice('nas', 'other') }, config: { ignoredConnections: ['other'] }, rules: [rule('nas', { monitorAlways: true })],
    });
    for (const id of ['wifi', 'nas', 'zb']) setAvailable(id, false);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(fired.filter((f) => f.startsWith('device_unavailable')).sort(), ['device_unavailable:nas', 'device_unavailable:zb']);
    assert.equal(counts.unavailableCount, 2);
    assert.deepEqual(app.getUnavailableStatus().ids.sort(), ['nas', 'zb']);
    assert.equal(await conditions.device_is_unavailable({ device: { id: 'wifi' } }), false);
    assert.equal(await conditions.device_is_unavailable({ device: { id: 'nas' } }), true);
    assert.ok(!app.eventLog.some((e) => e.device === 'wifi'));
  });

  test('a device already offline at the app start stays silent too', async () => {
    const { app } = await startApp({ devices: { wifi: makeDevice('wifi', 'other', { available: false }) }, config: { ignoredConnections: ['other'] } });
    assert.equal(app.getUnavailableStatus().count, 0);
  });

  test('switching off removes current problems from every counter right away and after the scan', async () => {
    const { app, counts, setAvailable } = await startApp({ devices: { wifi: makeDevice('wifi', 'other'), zb: makeDevice('zb', 'zigbee') } });
    setAvailable('wifi', false);
    await app.runScan();
    assert.deepEqual([counts.unavailableCount, counts.notReportingCount, counts.lowBatteryCount, counts.problemCount], [1, 2, 2, 2]);
    await app.saveConfig({ config: { ...app.config, ignoredConnections: ['other'] } });
    assert.equal(counts.unavailableCount, 0);
    await app.runScan();
    assert.deepEqual([counts.unavailableCount, counts.notReportingCount, counts.lowBatteryCount, counts.problemCount], [0, 1, 1, 1]);
    assert.ok(!app.eventLog.some((e) => e.device === 'wifi' && /Recovered|available$/.test(e.type) && e.type !== 'unavailable'), 'no false recovery in the log');
    assert.equal(app.problemSince.notReporting.wifi, undefined);
  });

  test('a live update without flags keeps the known connection', async () => {
    const { app } = await startApp({ devices: { zb: makeDevice('zb', 'zigbee') }, config: { ignoredConnections: ['other'] } });
    app._handleDeviceUpdate({ id: 'zb', name: 'zb', available: false });
    assert.equal(app.getUnavailableStatus().count, 1);
  });

  test('the global pause keeps the reason, so a silenced device is not carried as paused', () => {
    const result = scanner.runScan({
      devices: all(), zones: {}, rules: [], config: { ...DEFAULT_CONFIG, ignoredConnections: ['other'] }, globalPause: true,
    });
    const reasons = Object.fromEntries(result.excluded.map((d) => [d.id, d.reason]));
    assert.deepEqual([reasons.wifi, reasons.zb], ['connection', 'paused']);
  });

  test('saving: unknown values are dropped, a missing setting is kept, a reset clears it', async () => {
    const { app } = await startApp({ devices: all() });
    await app.saveConfig({ config: { ...app.config, ignoredConnections: ['wifi', 'other', 'other', null] } });
    assert.deepEqual(app.config.ignoredConnections, ['other']);
    const { ignoredConnections, ...oldPage } = app.config;
    assert.deepEqual(ignoredConnections, ['other']);
    await app.saveConfig({ config: oldPage });
    assert.deepEqual(app.config.ignoredConnections, ['other']);
    await app.saveConfig({ config: { ...app.config, ignoredConnections: 'other' } });
    assert.deepEqual(app.config.ignoredConnections, []);
    await app.saveConfig({ config: { ...app.config, ignoredConnections: ['zwave'] } });
    await app.resetSettings();
    assert.deepEqual(app.config.ignoredConnections, []);
  });

  test('the settings page gets each device\'s connection', async () => {
    const { app } = await startApp({ devices: all() });
    const byId = Object.fromEntries((await app.getRawDevices()).map((d) => [d.id, d.connection]));
    assert.deepEqual(byId, {
      zb: 'zigbee', zw: 'zwave', mt: 'matter', wifi: 'other', hand: 'other',
    });
  });
});

describe('Flow: which devices have a problem right now', () => {
  const get = (ctx, problem) => ctx.actions.get_problem_devices({ problem });

  test('lists every kind, leaves out unmonitored, paused and ignored devices', async () => {
    const devices = {
      b: makeDevice('b', 'zigbee', { name: 'Beta' }),
      a: makeDevice('a', 'zigbee', { name: 'Alpha' }),
      off: makeDevice('off', 'zigbee'),
      wifi: makeDevice('wifi', 'other'),
      flaky: makeDevice('flaky', 'zwave', { name: 'Flaky' }),
    };
    const ctx = await startApp({
      devices,
      config: { ignoredConnections: ['other'], alarmWatchEnabled: true },
      rules: [rule('off', { excludeAll: true }), rule('flaky', { excludeFromUnavailable: true, excludeFromNotReporting: true }), rule('a', { alarmCapabilities: ['alarm_water'] })],
    });
    Object.keys(devices).forEach((id) => ctx.setAvailable(id, false));
    await ctx.app.runScan();
    assert.deepEqual(await get(ctx, 'unavailable'), { count: 2, devices: 'Alpha, Beta' });
    assert.deepEqual(await get(ctx, 'notReporting'), { count: 2, devices: 'Alpha, Beta' });
    assert.deepEqual(await get(ctx, 'lowBattery'), { count: 3, devices: 'Alpha, Beta, Flaky' });
    assert.deepEqual(await get(ctx, 'alarm'), { count: 1, devices: 'Alpha' });
    const any = await get(ctx, 'any');
    assert.deepEqual(any, { count: 3, devices: 'Alpha, Beta, Flaky' });
    assert.equal(any.count, ctx.counts.problemCount, 'same as the virtual device');

    await ctx.app.pauseDevice('a', '2099-01-01');
    for (const kind of ['unavailable', 'notReporting', 'alarm']) assert.ok(!(await get(ctx, kind)).devices.includes('Alpha'), kind);
  });

  test('nothing wrong gives 0 and "-", an unknown kind is an error', async () => {
    const ctx = await startApp({ devices: {} });
    for (const kind of ['any', 'unavailable', 'notReporting', 'lowBattery', 'alarm']) {
      assert.deepEqual(await get(ctx, kind), { count: 0, devices: '-' });
    }
    await assert.rejects(get(ctx, 'nonsense'));
  });

  test('the list is complete, also with more than ten devices', async () => {
    const devices = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`d${i}`, makeDevice(`d${i}`, 'zigbee', { available: false })]));
    const ctx = await startApp({ devices });
    const result = await get(ctx, 'unavailable');
    assert.equal(result.count, 25);
    assert.equal(result.devices.split(', ').length, 25);
  });

  test('the "newly unavailable" card also names the devices that were already down', async () => {
    const ctx = await startApp({
      devices: { old: makeDevice('old', 'zigbee', { name: 'Old', available: false }), fresh: makeDevice('fresh', 'zigbee', { name: 'Fresh' }) },
    });
    ctx.setAvailable('fresh', false);
    // eslint-disable-next-line homey-app/global-timers
    await new Promise((resolve) => setTimeout(resolve, 3200));
    const fired = ctx.tokensFired.filter((t) => t.cardId === 'devices_unavailable_summary').pop();
    assert.equal(fired.devices, 'Fresh');
    assert.equal(fired.all_devices, 'Fresh, Old');
  });
});

describe('settings page', () => {
  // The page's own functions, taken from the HTML.
  function makePage(ignored, rules = []) {
    const html = fs.readFileSync(path.join(__dirname, '..', 'settings', 'index.html'), 'utf8');
    const source = html.slice(html.indexOf('function getDeviceRule(id)'), html.indexOf('// Geräte-Tab: device tiles'));
    // eslint-disable-next-line no-new-func
    return new Function('state', `function genId() { return 'new'; } ${source}
      return {
        state: state, setDeviceMonitored: setDeviceMonitored, unmonitoredReason: unmonitoredReason, getDeviceRule: getDeviceRule, cleanupDeviceRule: cleanupDeviceRule,
      };`)({ rules, ignoredConnections: ignored });
  }

  test('decides exactly like the app', () => {
    for (const ignored of [[], ['other']]) {
      for (const fields of [null, {}, { excludeAll: true }, { monitorAlways: true }, { excludeAll: true, monitorAlways: true }]) {
        for (const connection of scanner.CONNECTIONS) {
          const r = fields ? rule('a', fields) : null;
          assert.equal(makePage(ignored).unmonitoredReason({ connection }, r), scanner.unmonitoredReason(r, connection, { ignoredConnections: ignored }));
        }
      }
    }
  });

  test('the switch: on = exception, off = follows the connection again and leaves no rule behind', () => {
    const page = makePage(['other']);
    const device = { id: 'a', name: 'A', connection: 'other' };
    page.setDeviceMonitored(device, true);
    page.cleanupDeviceRule('a');
    assert.equal(page.unmonitoredReason(device, page.getDeviceRule('a')), null);
    assert.equal(page.getDeviceRule('a').monitorAlways, true);
    page.setDeviceMonitored(device, false);
    page.cleanupDeviceRule('a');
    assert.equal(page.getDeviceRule('a'), undefined);
    assert.equal(page.unmonitoredReason(device, undefined), 'connection');
  });

  test('the switch with the connection on works as before', () => {
    const page = makePage([]);
    const device = { id: 'a', name: 'A', connection: 'other' };
    page.setDeviceMonitored(device, false);
    page.cleanupDeviceRule('a');
    assert.equal(page.getDeviceRule('a').excludeAll, true);
    page.setDeviceMonitored(device, true);
    page.cleanupDeviceRule('a');
    assert.equal(page.getDeviceRule('a'), undefined);
  });
});
