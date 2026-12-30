#!/usr/bin/env node
'use strict';

// Lists the sensors that report changes most often. homebridge-alexa passes on
// one event every 10 seconds. When too many wait, it drops all of them, including
// the ones from this plugin, until it is quiet for 150 seconds.
//
// Usage, in the Homebridge folder:
//   node node_modules/homebridge-away-mode/tools/find-busy-sensors.js [seconds] [config.json]
//
// The last lines are an entry for the "Device List" of homebridge-alexa that excludes
// every motion, occupancy and contact sensor except the ones from this plugin. To keep
// others, add for example: --keep "Front Door,Hallway"
//
// It only listens and changes nothing. Homebridge must run in insecure mode,
// which homebridge-alexa needs as well.

const fs = require('fs');
const http = require('http');
const net = require('net');

const args = process.argv.slice(2);
const keepAt = args.indexOf('--keep');
const keep = keepAt < 0 ? [] : (args.splice(keepAt, 2)[1] || '').split(',').map(n => n.trim()).filter(Boolean);
const seconds = Number(args[0]) || 30;
const file = args[1] || 'config.json';
const config = JSON.parse(fs.readFileSync(file, 'utf8'));
const alexa = (config.platforms || []).find(p => p.platform === 'Alexa') || {};

// The characteristics that homebridge-alexa listens to
const SENSORS = { '22': 'motion', '71': 'occupancy', '6A': 'contact' };
const TYPES = { ...SENSORS, 'E': 'door', '6D': 'position', '73': 'doorbell' };
if (alexa.alexaAlertSensors) Object.assign(TYPES, { '76': 'smoke', '69': 'carbon monoxide', '70': 'leak' });

const DOORBELL = '121';
// On, active, brightness, target position, target door, lock and temperature: a device to control
const CONTROLS = ['25', 'B0', '8', '7C', '32', '1E', '35'];

const ownSensors = (config.accessories || []).filter(a => a.accessory === 'AwayMode')
    .flatMap(a => (a.sensors || []).map(s => s.name));

// Same rule as homebridge-alexa: the exact name, or a regular expression found in it
function isDenied(name) {
    return alexa.deviceListHandling === 'deny' && (alexa.deviceList || []).some(entry => {
        if (typeof entry !== 'string' || !entry.trim()) return false;
        if (entry === name) return true;
        try { return new RegExp(entry).test(name); } catch { return false; }
    });
}

const shortType = type => type.replace(/-0000-1000-8000-0026BB765291$/i, '').replace(/^0+/, '').toUpperCase();

function bridges(config) {
    const list = [{ name: 'Homebridge', port: config.bridge.port, pin: config.bridge.pin }];
    for (const block of [...(config.accessories || []), ...(config.platforms || [])]) {
        if (block._bridge) {
            list.push({
                name: block._bridge.name || block.name || block.platform || block.accessory,
                port: block._bridge.port,
                pin: block._bridge.pin || config.bridge.pin
            });
        }
    }
    return list;
}

function getAccessories(bridge) {
    return new Promise((resolve, reject) => {
        const request = http.get({
            host: '127.0.0.1', port: bridge.port, path: '/accessories', timeout: 15000,
            headers: { authorization: bridge.pin }
        }, response => {
            let body = '';
            response.setEncoding('utf8');
            response.on('data', d => body += d);
            response.on('end', () => {
                try {
                    if (response.statusCode !== 200) throw new Error('status ' + response.statusCode);
                    resolve(JSON.parse(body).accessories);
                } catch (err) { reject(err); }
            });
        });
        request.on('timeout', () => request.destroy(new Error('no answer')));
        request.on('error', reject);
    });
}

async function listen(bridge, counts, found, controlled) {
    const sensors = new Map();
    for (const accessory of await getAccessories(bridge)) {
        const all = accessory.services.map(s => s.characteristics.find(c => shortType(c.type) === '23')?.value);
        for (const [i, service] of accessory.services.entries()) {
            const name = all[i] || all[0] || '?';
            if (service.characteristics.some(c => CONTROLS.includes(shortType(c.type)))) controlled.add(name);
            for (const c of service.characteristics) {
                const kind = TYPES[shortType(c.type)];
                if (kind === 'doorbell' && shortType(service.type) !== DOORBELL) continue;
                if (kind && c.perms.includes('ev')) {
                    const sensor = { name, kind, bridge: bridge.name, denied: isDenied(name) };
                    sensors.set(accessory.aid + '.' + c.iid, sensor);
                    if (SENSORS[shortType(c.type)]) found.push(sensor);
                }
            }
        }
    }
    if (!sensors.size) return 0;

    const body = JSON.stringify({
        characteristics: [...sensors.keys()].map(key => ({ aid: +key.split('.')[0], iid: +key.split('.')[1], ev: true }))
    });
    const socket = net.connect(bridge.port, '127.0.0.1');
    socket.on('error', err => console.log(`${bridge.name}: ${err.message}`));
    socket.on('close', () => console.log(`${bridge.name}: connection lost, changes after this are missing`));
    socket.write(`PUT /characteristics HTTP/1.1\r\nHost: 127.0.0.1\r\nauthorization: ${bridge.pin}\r\n` +
        `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);

    let text = '';
    socket.setEncoding('utf8');
    let answered = false;
    socket.on('data', data => {
        text += data;
        if (!answered) {
            const answer = /HTTP\/1\.1 (\d+)/.exec(text);
            if (answer) {
                answered = true;
                if (answer[1] !== '204') console.log(`${bridge.name}: not every sensor could be followed (status ${answer[1]})`);
            }
        }
        const event = /\{"aid":(\d+),"iid":(\d+),"value":[^{}]*\}/g;
        let match, end = 0;
        while ((match = event.exec(text))) {
            end = event.lastIndex;
            const sensor = sensors.get(match[1] + '.' + match[2]);
            if (sensor) counts.set(sensor, (counts.get(sensor) || 0) + 1);
        }
        text = text.slice(end).slice(-5000);
    });
    return sensors.size;
}

function report(busy, found, controlled) {
    const sent = busy.filter(([s]) => !s.denied).reduce((sum, [, n]) => sum + n, 0);
    console.log(`\n${sent} changes went to homebridge-alexa. It can pass on ${Math.floor(seconds / 10)} in ${seconds} seconds.`);

    const names = [...new Set(found.filter(s => !s.denied && !ownSensors.includes(s.name) && !keep.includes(s.name)).map(s => s.name))].sort();
    const shared = names.filter(n => controlled.has(n));
    const entry = names.filter(n => !controlled.has(n)).map(n => n.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'));
    if (shared.length) console.log(`\nNot in the entry, because a device to control has the same name: ${shared.join(', ')}`);
    if (entry.length) console.log(`\nDevice List entry (ignore) for the ${entry.length} other sensors:\n^(${entry.join('|')})$`);
}

(async () => {
    const counts = new Map();
    const found = [];
    const controlled = new Set();
    let total = 0;
    for (const bridge of bridges(config)) {
        if (!bridge.port) {
            console.log(`${bridge.name}: skipped, its port is not in ${file}`);
            continue;
        }
        try {
            total += await listen(bridge, counts, found, controlled);
        } catch (err) {
            console.log(`${bridge.name}: could not be read (${err.message})`);
        }
    }
    console.log(`Listening to ${total} sensors for ${seconds} seconds ...`);
    setTimeout(() => {
        const busy = [...counts].sort((a, b) => b[1] - a[1]);
        for (const [s, n] of busy) console.log(`${String(n).padStart(4)} changes  ${s.name} (${s.kind}, ${s.bridge})${s.denied ? ' - already excluded' : ''}`);
        if (!busy.length) console.log('No sensor reported a change.');
        report(busy, found, controlled);
        process.exit();
    }, seconds * 1000);
})().catch(err => { console.error(err.message); process.exit(1); });
