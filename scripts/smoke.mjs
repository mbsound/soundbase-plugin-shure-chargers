#!/usr/bin/env node
// Boot the plugin the way SoundBase does and check it answers.
//
// Unit tests import the adapter. This does not: it spawns `main.js` as a
// child process, reads the stdout handshake, and talks HTTP — the same three
// things the host does. A plugin whose tests pass but whose handshake never
// arrives is invisible to SoundBase, and the symptom is "my plugin does not
// appear" with nothing in any log to explain it.
//
// The device path is exercised against the simulated SBRC (the fake speaks
// the real wire protocol on loopback), so the check proves discovery, the
// session prologue, state on the event stream and a command round trip with
// nothing attached — which is what a CI runner has.
//
//   npm run smoke                          # simulated unit
//   SB_BATTERY_HOST=192.0.2.10 SB_BATTERY_MODEL=sbrc npm run smoke   # also read a real one
//
// Against a real unit only reads are performed; nothing is changed.

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HANDSHAKE = 'SB_PLUGIN_READY ';
const BOOT_TIMEOUT_MS = 20_000;
const OPEN_TIMEOUT_MS = 15_000;
const REAL_HOST = process.env.SB_BATTERY_HOST;

const main = fileURLToPath(new URL('../main.js', import.meta.url));
const ok = (msg) => process.stdout.write(`  ok    ${msg}\n`);
const skip = (msg) => process.stdout.write(`  skip  ${msg}\n`);

const child = spawn(process.execPath, [main], {
  stdio: ['ignore', 'pipe', 'inherit'],
  env: { ...process.env, SB_BATTERY_SIMULATE: 'sbrc' },
});
let failed = false;
const finish = (code) => {
  child.kill();
  process.exit(code);
};

process.stdout.write('booting the plugin\n');

const port = await new Promise((resolve, reject) => {
  const timer = setTimeout(
    () =>
      reject(
        new Error(
          `no ${HANDSHAKE.trim()} line within ${BOOT_TIMEOUT_MS / 1000}s. ` +
            'The host waits for this and gives up the same way.'
        )
      ),
    BOOT_TIMEOUT_MS
  );
  let buffered = '';
  child.stdout.on('data', (chunk) => {
    buffered += chunk;
    process.stdout.write(chunk);
    const line = buffered.split('\n').find((l) => l.startsWith(HANDSHAKE));
    if (!line) return;
    clearTimeout(timer);
    try {
      resolve(JSON.parse(line.slice(HANDSHAKE.length)).port);
    } catch {
      reject(new Error(`handshake line is not valid JSON: ${line}`));
    }
  });
  child.on('error', reject);
  child.on('exit', (code) =>
    reject(new Error(`the plugin exited before handshaking (code ${code})`))
  );
}).catch((err) => {
  process.stderr.write(`\nFAILED: ${err.message}\n`);
  finish(1);
});

const base = `http://127.0.0.1:${port}`;
const call = async (method, path, body) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text}`);
  return json;
};
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const deviceRow = async (id) => (await call('GET', '/devices')).devices.find((d) => d.id === id);
const waitForStatus = async (id, wanted, timeoutMs) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const row = await deviceRow(id);
    if (row?.status.status === wanted) return row;
    if (row?.status.status === 'failed') throw new Error(`${id} failed: ${row.status.message}`);
    if (Date.now() > deadline) throw new Error(`${id} did not reach status ${wanted} within ${timeoutMs / 1000}s (last: ${row?.status.status})`);
    await delay(100);
  }
};

// a minimal SSE reader: the latest value of every state key per device
async function watchState() {
  const controller = new AbortController();
  const res = await fetch(`${base}/events`, { signal: controller.signal });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const latest = new Map(); // deviceId -> Map(key -> value)
  let buffer = '';
  (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          if (!/^event: device-state$/m.test(frame)) continue;
          const data = JSON.parse(/^data: (.*)$/m.exec(frame)[1]);
          const map = latest.get(data.deviceId) ?? new Map();
          for (const patch of data.patches) map.set(patch.key, patch.value);
          latest.set(data.deviceId, map);
        }
      }
    } catch {
      // aborted
    }
  })();
  return { latest, close: () => controller.abort() };
}

const state = await watchState();

try {
  ok(`handshake reported port ${port}`);

  const health = await call('GET', '/health');
  if (health.ok !== true) throw new Error('/health did not report ok');
  ok('/health');

  const info = await call('GET', '/info');
  ok(`/info — ${info.name} ${info.version}, core ${info.contract.core}, modules ${Object.keys(info.contract.modules ?? {}).join('+')}`);

  // discovery: the simulated unit appears on the first listing
  let sim = null;
  for (let i = 0; i < 30 && !sim; i += 1) {
    sim = (await call('GET', '/devices')).devices.find((d) => d.id === 'sim:sbrc');
    if (!sim) await delay(100);
  }
  if (!sim) throw new Error('the simulated SBRC was not discovered');
  ok(`/devices — simulated unit discovered as ${sim.product}`);

  await call('POST', '/devices', { id: sim.id, product: sim.product, config: {} });
  const opened = await waitForStatus(sim.id, 'ok', OPEN_TIMEOUT_MS);
  ok(`simulated unit opened — ${opened.channelCount} channels, ${opened.properties.length} properties, layout ${opened.layout ? 'present' : 'absent'}`);

  await delay(200);
  const BAYS = 'x.shure-battery.bays';
  const bays = Object.values(state.latest.get(sim.id)?.get(BAYS) ?? {});
  if (bays.length !== 8) throw new Error(`no eight-bay state arrived (${bays.length} bays)`);
  ok(`device-state — bays ${bays.map((b) => b.state).join(' / ')}`);

  const dev = encodeURIComponent(sim.id);
  const storage = () => state.latest.get(sim.id)?.get('storageMode');
  for (const on of [true, false]) {
    await call('POST', `/devices/${dev}/commands`, { propertyId: 'storageMode', value: on });
    for (let i = 0; i < 20 && storage() !== on; i += 1) await delay(50);
    if (storage() !== on) throw new Error('the storage mode command was accepted but no change came back');
    ok(`command — storage mode ${on ? 'on' : 'off'}, confirmed by read-back`);
  }

  if (REAL_HOST) {
    const id = `net:${REAL_HOST}`;
    const product = `plugin:shure-battery/${process.env.SB_BATTERY_MODEL ?? 'sbrc'}`;
    await call('POST', '/devices', { id, product, config: { host: REAL_HOST } });
    await waitForStatus(id, 'ok', 40_000);
    await delay(1000);
    const real = state.latest.get(id);
    ok(`real charger ${REAL_HOST} opened — "${real?.get('deviceName')}"`);
    for (const [n, b] of Object.entries(real?.get(BAYS) ?? {})) ok(`  ${n} ${b.state} ${b.charge ?? ''}`);
    ok('read only: nothing on the real charger was changed');
  } else {
    skip('SB_BATTERY_HOST not set, so no real unit was contacted');
  }
} catch (err) {
  process.stderr.write(`\nFAILED: ${err.message}\n`);
  failed = true;
}

state.close();
process.stdout.write(failed ? '\nsmoke check failed\n' : '\nsmoke check passed\n');
finish(failed ? 1 : 0);
