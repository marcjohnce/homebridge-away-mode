'use strict';

// Run with: npm test   (Node 22 or later)
// All locations and sensor names in here are made up.
process.env.TZ = 'Europe/Berlin';

const { test, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const storage = require('node-persist');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

class FakeService {
    constructor(name) { this.name = name; this.values = {}; this.handlers = {}; }
    getCharacteristic(c) {
        const chain = { on: (event, fn) => { this.handlers[c + ':' + event] = fn; return chain; } };
        return chain;
    }
    addOptionalCharacteristic() {}
    setCharacteristic(c, v) { this.values[c] = v; return this; }
    updateCharacteristic(c, v) { this.values[c] = v; return this; }
}

let AwayMode;
require('../index.js')({
    hap: {
        Service: { Switch: FakeService, MotionSensor: FakeService },
        Characteristic: { On: 'On', MotionDetected: 'MotionDetected', ConfiguredName: 'ConfiguredName' }
    },
    user: { persistPath: () => '/nonexistent' },
    registerAccessory: (plugin, name, ctor) => { AwayMode = ctor; }
});

let stored;
let messages;

beforeEach(() => {
    stored = {};
    messages = [];
    storage.init = mock.fn(async () => {});
    storage.getItem = mock.fn(async key => stored[key]);
    storage.setItem = mock.fn(async (key, value) => { stored[key] = value; });
});

afterEach(() => {
    mock.timers.reset();
});

const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

function create(config, now) {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: new Date(now) });
    const log = m => messages.push(String(m));
    log.debug = () => {};
    log.warn = log.error = log;
    return new AwayMode(log, config);
}

// Advance the clock in one minute steps and record when each sensor goes on.
async function run(away, duration) {
    const activations = away.sensors.map(() => []);
    const before = away.serviceStates.map(s => s.motionDetected);
    for (let t = 0; t < duration; t += MINUTE) {
        mock.timers.tick(MINUTE);
        await flush();
        away.serviceStates.forEach((s, i) => {
            if (s.motionDetected && !before[i]) activations[i].push(new Date());
            before[i] = s.motionDetected;
        });
    }
    return activations;
}

async function start(config, now) {
    const away = create(config, now);
    mock.timers.tick(1);
    await flush();
    await away.setOn(true);
    await flush();
    return away;
}

const fast = { minOffTime: 60, maxOffTime: 60, minOnTime: 60, maxOnTime: 60 };
const berlin = { lat: 52.52, long: 13.405 };

test('an empty activeTimesForSensor list falls back to the global activeTimes', async () => {
    const away = await start({
        ...fast,
        sensors: [{ name: 'A', activeTimesForSensor: [] }],
        activeTimes: [{ start: '18:00', end: '20:00' }]
    }, '2026-01-10T17:00:00');
    const [a] = await run(away, 4 * HOUR);
    assert.ok(a.length > 0, 'sensor never turned on');
    assert.ok(a.every(d => d.getHours() >= 18 && d.getHours() < 20));
});

test('a period without a start and an end falls back to the global activeTimes', async () => {
    const away = await start({
        ...fast,
        sensors: [{ name: 'A', activeTimesForSensor: [{}] }, { name: 'B', activeTimesForSensor: [{ absolute: true }] }],
        activeTimes: [{}, { start: '18:00', end: '20:00' }]
    }, '2026-01-10T05:00:00');
    for (const times of await run(away, 16 * HOUR)) {
        assert.ok(times.length > 0);
        assert.ok(times.every(d => d.getHours() >= 18));
    }
});

test('an empty global activeTimes list means always active', async () => {
    const away = await start({ ...fast, sensors: [{ name: 'A' }], activeTimes: [] }, '2026-01-10T12:00:00');
    const [a] = await run(away, HOUR);
    assert.ok(a.length > 0);
});

test('times without a leading zero are accepted', async () => {
    const away = await start({
        ...fast, sensors: [{ name: 'A' }], activeTimes: [{ start: '6:00', end: '8:00' }]
    }, '2026-01-10T05:30:00');
    const [a] = await run(away, 3 * HOUR);
    assert.ok(a.length > 0);
    assert.ok(a.every(d => d.getHours() >= 6 && d.getHours() < 8));
});

test('a period with only an end does not crash (issue #34)', async () => {
    const away = await start({
        ...fast, sensors: [{ name: 'A', activeTimesForSensor: [{ end: '08:00' }] }]
    }, '2026-01-10T06:00:00');
    const [a] = await run(away, 4 * HOUR);
    assert.ok(a.length > 0);
    assert.ok(a.every(d => d.getHours() < 8));
});

test('an unreadable time is reported and only that period is ignored', async () => {
    const away = await start({
        ...fast, sensors: [{ name: 'A' }],
        activeTimes: [{ start: 'soon', end: '08:00' }, { start: '18:00', end: '20:00' }]
    }, '2026-01-10T05:00:00');
    const [a] = await run(away, 16 * HOUR);
    assert.ok(a.length > 0);
    assert.ok(a.every(d => d.getHours() >= 18));
    assert.ok(messages.some(m => m.includes('soon')));
});

test('maxActivations is enforced in every period', async () => {
    const away = await start({
        ...fast, sensors: [{ name: 'A' }],
        activeTimes: [
            { start: '06:00', end: '08:00', maxActivations: 2 },
            { start: '18:00', end: '20:00', maxActivations: 3 }
        ]
    }, '2026-01-10T05:00:00');
    const [a] = await run(away, 16 * HOUR);
    assert.equal(a.filter(d => d.getHours() < 12).length, 2);
    assert.equal(a.filter(d => d.getHours() > 12).length, 3);
});

test('maxActivations is counted per sensor', async () => {
    const away = await start({
        ...fast, sensors: [{ name: 'A' }, { name: 'B' }],
        activeTimes: [{ start: '18:00', end: '20:00', maxActivations: 4 }]
    }, '2026-01-10T17:00:00');
    const [a, b] = await run(away, 4 * HOUR);
    assert.deepEqual([a.length, b.length], [4, 4]);
});

test('maxActivations starts again the next day, also without a check in between', async () => {
    const away = await start({
        sensors: [{ name: 'A' }], minOffTime: 3600, maxOffTime: 3600, minOnTime: 60, maxOnTime: 60,
        activeTimes: [{ start: '12:00', end: '11:30', maxActivations: 2 }]
    }, '2026-01-10T12:30:00');
    const [a] = await run(away, 48 * HOUR);
    assert.equal(a.length, 4);
});

test('a sensor with a long on time is not kept waiting when it could not turn on', async () => {
    const away = await start({
        sensors: [{ name: 'A' }], minOffTime: 300, maxOffTime: 300, minOnTime: 14400, maxOnTime: 14400,
        activeTimes: [{ start: '06:00', end: '08:00', absolute: true }]
    }, '2026-01-10T05:00:00');
    const [a] = await run(away, 4 * HOUR);
    assert.equal(a.length, 1);
    assert.equal(a[0].getHours(), 6);
});

test('absolute turns the sensor off at the end of the period, across midnight', async () => {
    const away = await start({
        sensors: [{ name: 'A' }], minOffTime: 300, maxOffTime: 300, minOnTime: 14400, maxOnTime: 14400,
        activeTimes: [{ start: '23:00', end: '01:00', absolute: true }]
    }, '2026-01-10T22:50:00');
    await run(away, 2 * HOUR);
    assert.equal(away.serviceStates[0].motionDetected, true);
    await run(away, 12 * MINUTE);
    assert.equal(away.serviceStates[0].motionDetected, false);
});

test('sunset is recomputed every day and a partial offset works', async () => {
    const away = create({
        ...fast, sensors: [{ name: 'A' }], location: berlin, offset: { sunset: -15 },
        activeTimes: [{ start: 'sunset', end: '01:00' }]
    }, '2026-01-10T12:00:00');
    const first = away.sensors[0].activeSeconds[0].start;
    assert.ok(first > 15.5 * 3600 && first < 16.5 * 3600, `sunset at ${first}`);
    await run(away, 20 * 24 * HOUR);
    const later = away.sensors[0].activeSeconds[0].start;
    assert.ok(later - first > 20 * 60 && later - first < 60 * 60, `moved by ${later - first}`);
});

test('a day without a sunset does not crash', () => {
    assert.doesNotThrow(() => create({
        sensors: [{ name: 'A' }], location: { lat: 78.2, long: 15.6 },
        activeTimes: [{ start: 'sunset', end: '01:00' }]
    }, '2026-06-21T12:00:00'));
});

test('maxOnSensors limits how many sensors are on at once', async () => {
    const away = await start({
        minOffTime: 60, maxOffTime: 120, minOnTime: 600, maxOnTime: 1200, maxOnSensors: 2,
        sensors: ['A', 'B', 'C', 'D'].map(name => ({ name }))
    }, '2026-01-10T12:00:00');
    for (let i = 0; i < 300; i++) {
        await run(away, MINUTE);
        assert.ok(away.countOfOnSensors() <= 2);
    }
});

test('away mode and sensors that were on are restored after a restart', async () => {
    stored = { active: 'true', A: 'true', B: 'false' };
    const away = create({ ...fast, sensors: [{ name: 'A' }, { name: 'B' }] }, '2026-01-10T12:00:00');
    mock.timers.tick(1);
    await flush();
    assert.equal(away.isSwitchOn, true);
    assert.deepEqual(away.serviceStates.map(s => s.motionDetected), [true, false]);
});

test('switching off right after a restart really stops the sensors', async () => {
    stored = { active: 'true', A: 'true' };
    const away = create({
        ...fast, sensors: [{ name: 'A' }], activeTimes: [{ start: '18:00', end: '20:00' }]
    }, '2026-01-10T17:59:00');
    mock.timers.tick(1);
    await flush();
    await away.setOn(false);
    const [a] = await run(away, 2 * HOUR);
    assert.equal(a.length, 0);
    assert.equal(away.serviceStates[0].motionDetected, false);
});

test('switching off while a sensor is still being restored stops it', async () => {
    stored = { active: 'true', A: 'true' };
    let release;
    storage.getItem.mock.mockImplementation(key =>
        key === 'A' ? new Promise(r => { release = () => r('true'); }) : Promise.resolve(stored[key]));
    const away = create({ ...fast, sensors: [{ name: 'A' }] }, '2026-01-10T12:00:00');
    mock.timers.tick(1);
    await flush();
    await away.setOn(false);
    release();
    await flush();
    const [a] = await run(away, HOUR);
    assert.equal(a.length, 0);
    assert.equal(away.serviceStates[0].motionDetected, false);
});

test('away mode still works when its state cannot be saved', async () => {
    storage.setItem.mock.mockImplementation(async () => { throw new Error('disk full'); });
    const away = create({ ...fast, sensors: [{ name: 'A' }] }, '2026-01-10T12:00:00');
    mock.timers.tick(1);
    await flush();
    let answered = false;
    await away.setOn(true, () => { answered = true; });
    const [a] = await run(away, HOUR);
    assert.ok(answered);
    assert.ok(a.length > 0);
    assert.ok(messages.some(m => m.includes('disk full')));
});

const motion = away => away.serviceStates.map(s => s.motionDetected);
const shown = away => away.serviceMotions.map(s => s.values.MotionDetected);
// Sensor changes are reported half a second apart
// (the mock clock is only exact for nested timers when it moves in small steps)
const advance = ms => { for (let t = 0; t < ms; t += 100) mock.timers.tick(100); };
const settle = () => advance(2000);
const rooms = () => ['A', 'B', 'C'].map(name => ({ name }));

async function press(service, on) {
    let answered = false;
    service.handlers['On:set'](on, () => { answered = true; });
    await flush();
    assert.ok(answered);
}

test('the test switch turns all sensors on for a minute, outside active times and above the limit', async () => {
    const away = create({
        ...fast, sensors: rooms(), maxOnSensors: 1, activeTimes: [{ start: '18:00', end: '20:00' }]
    }, '2026-01-10T12:00:00');
    mock.timers.tick(2);
    await flush();
    await press(away.serviceTest, true);
    settle();
    assert.deepEqual(shown(away), [true, true, true]);
    mock.timers.tick(58000);
    assert.deepEqual(shown(away), [true, true, true]);
    mock.timers.tick(1000);
    settle();
    assert.deepEqual(shown(away), [false, false, false]);
    assert.equal(away.serviceTest.values.On, false);
    assert.equal(stored.A, undefined);
    const activations = await run(away, HOUR);
    assert.deepEqual(activations.map(a => a.length), [0, 0, 0]);
});

test('a test turns sensors that are on off first and away mode continues afterwards', async () => {
    const away = await start({ ...fast, maxOnTime: 3600, minOnTime: 3600, sensors: rooms() }, '2026-01-10T12:00:00');
    await run(away, 2 * MINUTE);
    assert.deepEqual(motion(away), [true, true, true]);
    await press(away.serviceTest, true);
    settle();
    assert.deepEqual(shown(away), [false, false, false]);
    mock.timers.tick(5000);
    settle();
    assert.deepEqual(shown(away), [true, true, true]);
    mock.timers.tick(60000);
    settle();
    assert.deepEqual(shown(away), [false, false, false]);
    await run(away, 2 * MINUTE);
    assert.deepEqual(motion(away), [true, true, true]);
});

test('a test can be ended early', async () => {
    const away = create({ ...fast, sensors: rooms() }, '2026-01-10T12:00:00');
    mock.timers.tick(2);
    await flush();
    await press(away.serviceTest, true);
    advance(1000);
    await press(away.serviceTest, false);
    settle();
    assert.deepEqual(shown(away), [false, false, false]);
    await run(away, 10 * MINUTE);
    assert.deepEqual(motion(away), [false, false, false]);
});

test('away mode can be switched during a test', async () => {
    const away = create({ ...fast, sensors: rooms() }, '2026-01-10T12:00:00');
    mock.timers.tick(2);
    await flush();
    await press(away.serviceTest, true);
    mock.timers.tick(1000);
    await press(away.serviceSwitch, true);
    await press(away.serviceSwitch, false);
    assert.deepEqual(motion(away), [true, true, true]);
    await press(away.serviceSwitch, true);
    mock.timers.tick(60000);
    assert.deepEqual(motion(away), [false, false, false]);
    const activations = await run(away, 10 * MINUTE);
    assert.ok(activations.every(a => a.length > 0));
    await press(away.serviceSwitch, false);
    await press(away.serviceTest, true);
    mock.timers.tick(61000);
    const after = await run(away, 10 * MINUTE);
    assert.deepEqual(after.map(a => a.length), [0, 0, 0]);
});

test('the test switch can be left out', () => {
    const away = create({ ...fast, sensors: rooms(), testSwitch: false }, '2026-01-10T12:00:00');
    assert.equal(away.getServices().length, 4);
});

test('sensor changes are reported at least half a second apart, in order', async () => {
    const away = await start({ ...fast, minOnTime: 3600, maxOnTime: 3600, sensors: rooms() }, '2026-01-10T12:00:00');
    await run(away, 2 * MINUTE);
    settle();
    const reports = [];
    away.serviceMotions.forEach((service, i) => {
        service.updateCharacteristic = (c, v) => reports.push([i, v, Date.now()]);
    });
    await press(away.serviceSwitch, false);
    settle();
    assert.deepEqual(reports.map(([i, v]) => [i, v]), [[0, false], [1, false], [2, false]]);
    assert.ok(reports[1][2] - reports[0][2] >= 500 && reports[2][2] - reports[1][2] >= 500);
});
