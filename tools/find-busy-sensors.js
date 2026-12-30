#!/usr/bin/env node
'use strict';

// Lists the sensors that report changes most often. homebridge-alexa passes on
// one event every 10 seconds. When too many wait, it drops all of them, including
// the ones from this plugin, until it is quiet for 150 seconds.
//
// Usage, in the Homebridge folder:
//   node node_modules/homebridge-away-mode/tools/find-busy-sensors.js [seconds] [config.json]
//
// It only listens and changes nothing. Homebridge must run in insecure mode,
// which homebridge-alexa needs as well.

const fs = require('fs');
const http = require('http');
const net = require('net');

const seconds = Number(process.argv[2]) || 30;
const file = process.argv[3] || 'config.json';

// The characteristics that homebridge-alexa listens to
const TYPES = {
    '22': 'motion', '71': 'occupancy', '6A': 'contact', 'E': 'door', '6D': 'position',
    '76': 'smoke', '69': 'carbon monoxide', '70': 'leak', '73': 'button or doorbell'
};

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

async function listen(bridge, counts) {
    const sensors = new Map();
    for (const accessory of await getAccessories(bridge)) {
        const all = accessory.services.map(s => s.characteristics.find(c => shortType(c.type) === '23')?.value);
        for (const [i, service] of accessory.services.entries()) {
            for (const c of service.characteristics) {
                const kind = TYPES[shortType(c.type)];
                if (kind && c.perms.includes('ev')) {
                    sensors.set(accessory.aid + '.' + c.iid, { name: all[i] || all[0] || '?', kind, bridge: bridge.name });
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
    socket.write(`PUT /characteristics HTTP/1.1\r\nHost: 127.0.0.1\r\nauthorization: ${bridge.pin}\r\n` +
        `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);

    let text = '';
    socket.setEncoding('utf8');
    socket.on('data', data => {
        text += data;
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

(async () => {
    const counts = new Map();
    let total = 0;
    for (const bridge of bridges(JSON.parse(fs.readFileSync(file, 'utf8')))) {
        if (!bridge.port) {
            console.log(`${bridge.name}: skipped, its port is not in ${file}`);
            continue;
        }
        try {
            total += await listen(bridge, counts);
        } catch (err) {
            console.log(`${bridge.name}: could not be read (${err.message})`);
        }
    }
    console.log(`Listening to ${total} sensors for ${seconds} seconds ...`);
    setTimeout(() => {
        const busy = [...counts].sort((a, b) => b[1] - a[1]);
        for (const [s, n] of busy) console.log(`${String(n).padStart(4)} changes  ${s.name} (${s.kind}, ${s.bridge})`);
        if (!busy.length) console.log('No sensor reported a change.');
        process.exit();
    }, seconds * 1000);
})().catch(err => { console.error(err.message); process.exit(1); });
