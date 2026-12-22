// The adapter through the real shell over real HTTP, against simulated chargers
// that speak the wire protocol on loopback.

process.env.SB_BATTERY_SIMULATE = 'all';
process.env.SB_BATTERY_NO_DISCOVERY = '1';

import test from 'node:test';
import assert from 'node:assert/strict';
import { SSE_EVENTS } from '@soundbase/plugin-contract';
import { createMonitoringAdapter, getSimulation, propertyDescriptors, propertyGroups, resolveHost, settingValue, shutdownDiscovery } from '../adapter.js';
import { MODELS, modelById } from '../driver/chargers/models.js';
import { ADDR, KEY } from '../driver/chargers/properties.js';
import { isSwapped, networkOf, problemWith, writesFor } from '../driver/chargers/network.js';
import { SimulatedChargers, putBattery } from '../driver/fake/simulated.js';

const handle = await (await import('../main.js')).default;
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const BAYS = 'x.shure-battery.bays';
const ROWS = 'x.shure-battery.rows';
const UNIT = 'x.shure-battery.unit';
const u8 = (n) => Buffer.from([n]);

const request = async (method, path, body) => {
  const res = await fetch(`${handle.url}${path}`, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const raw = await res.text();
  return { status: res.status, body: raw ? JSON.parse(raw) : null };
};
const waitFor = async (check, what, timeoutMs = 5000) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hit = await check();
    if (hit) return hit;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await delay(20);
  }
};

// the latest state of every device, channels merged as the host merges them
const state = new Map();
const warnings = [];
const stream = new AbortController();
{
  const res = await fetch(`${handle.url}/events`, { signal: stream.signal });
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += value;
      let end;
      while ((end = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const event = /^event: (.*)$/m.exec(frame)?.[1];
        const data = /^data: (.*)$/m.exec(frame)?.[1];
        if (event !== SSE_EVENTS.DEVICE_STATE) { if (data) warnings.push({ event, data: JSON.parse(data) }); continue; }
        const { deviceId, patches } = JSON.parse(data);
        const held = state.get(deviceId) ?? {};
        for (const { key, value: v } of patches) held[key] = v?.channels && held[key]?.channels ? { ...v, channels: { ...held[key].channels, ...v.channels } } : v;
        state.set(deviceId, held);
      }
    }
  })().catch(() => {});
}

const row = async (id) => (await request('GET', '/devices')).body.devices.find((d) => d.id === id);
const open = async (model) => {
  const id = `sim:${model}`;
  await request('GET', '/devices');
  await request('POST', '/devices', { id, product: `plugin:shure-battery/${model}`, config: {} });
  return waitFor(async () => { const r = await row(id); return r?.status.status === 'ok' && r; }, `${id} to open`);
};
const command = (model, propertyId, value) => request('POST', `/devices/${encodeURIComponent(`sim:${model}`)}/commands`, { requestId: Math.random().toString(36), propertyId, value });
const bays = (model) => Object.values(state.get(`sim:${model}`)?.[BAYS] ?? {});

test.after(async () => {
  stream.abort();
  await handle.close();
  await shutdownDiscovery();
});

test('every model is discovered, opens, and reports every bay', async () => {
  await Promise.all(
    MODELS.map(async (m) => {
      const r = await open(m.id);
      assert.equal(r.channelCount, 1, m.name);
      const seen = await waitFor(() => bays(m.id).length === m.bays && bays(m.id)[0].charge !== null && bays(m.id), `${m.name} bays`);
      assert.equal(seen[0].state, m.docked && m.docked !== 'list' ? 'Docked' : 'Charging', m.name);
      assert.equal(seen[1].state, 'Full', m.name);
      const s = state.get(`sim:${m.id}`);
      assert.equal(s.connection.connected, true);
      // SoundBase reads a charger's one card from channel 0
      assert.deepEqual(Object.keys(s[ROWS].channels), ['0']);
      assert.equal(s.channelName.channels[0], m.name);
      assert.deepEqual(Object.keys(s[ROWS].channels[0]), Array.from({ length: m.bays }, (_, i) => `bay${i + 1}`));
      await waitFor(() => state.get(`sim:${m.id}`)[ROWS].channels[0].bay2.dot === 'full', `${m.name} dots`);
      assert.equal(state.get(`sim:${m.id}`)[ROWS].channels[0].bay1.dot, 'half');
      assert.ok(!('battery' in s), 'a flat battery on charge is no low-battery alert');
    })
  );
  assert.ok(!warnings.some((w) => JSON.stringify(w).includes('dropped-state')), 'every value was accepted by the shell');
});

test('each simulated charger keeps an address of its own, whichever others are simulated', async () => {
  const hosts = Object.fromEntries(getSimulation().units.map((u) => [u.model.id, u.host]));
  assert.equal(new Set(Object.values(hosts)).size, MODELS.length);
  const alone = new SimulatedChargers(['axt900']);
  await alone.start();
  assert.equal(alone.units[0].host, hosts.axt900);
  await alone.stop();
});

test('an SBRC shows its four modules, and follows one being pulled out', async () => {
  const { [UNIT]: unit } = state.get('sim:sbrc');
  assert.deepEqual([unit.module1, unit.module2, unit.module3, unit.module4], ['SBC-AX', 'SBM920', 'SBM910', 'SBM910M']);
  const fake = getSimulation().unit('sbrc');
  fake.setLocal(ADDR.SLOT_TYPE + 0x100, u8(0));
  await waitFor(() => bays('sbrc')[2].state === 'No Module', 'the slot to empty');
  assert.deepEqual([bays('sbrc')[3].state, bays('sbrc')[2].charge, bays('sbrc')[4].state], ['No Module', null, 'Charging']);
  assert.equal(state.get('sim:sbrc')[ROWS].channels[0].bay3.dot, 'empty');
  assert.equal(bays('sbrc')[0].module, 'SBC-AX');
});

test('a battery taken out of a bay leaves nothing behind', async () => {
  const fake = getSimulation().unit('sbc441');
  for (const [id, value] of putBattery(fake.store, modelById('sbc441'), 0, null)) fake.setLocal(id, value);
  await waitFor(() => bays('sbc441')[0].state === 'Empty', 'the bay to empty');
  const [bay] = bays('sbc441');
  assert.deepEqual([bay.charge, bay.health, bay.cycles, bay.timeToFull, bay.battery], [null, null, null, '', '']);
});

test('a transmitter lifted out of a dock clears its bay, and its battery is followed while it sits there', async () => {
  const sim = getSimulation();
  const dock = sim.unit('sbc250');
  const [cid] = [dock.store.get(ADDR.DOCKED_LIST).subarray(0, 16).toString('hex')];
  sim.docked.get(cid).setLocal(0x010f000d, u8(80));
  await waitFor(() => bays('sbc250')[0].charge === 80, 'the new charge');
  assert.equal(bays('sbc250')[0].deviceModel, 'ULXD8');
  dock.setLocal(ADDR.DOCKED_LIST, Buffer.concat([Buffer.alloc(16), dock.store.get(ADDR.DOCKED_LIST).subarray(16)]));
  await waitFor(() => bays('sbc250')[0].state === 'Empty', 'the bay to empty');
  assert.equal(bays('sbc250')[0].device, '');
  await waitFor(() => sim.docked.get(cid).sessions.size === 0, 'its session to close');
});

test('settings are written, read back and reported', async () => {
  for (const [model, id, value, read] of [
    ['sbrc', 'deviceName', 'Rack 2', (s) => s.deviceName],
    ['sbrc', 'storageMode', true, (s) => s.storageMode],
    ['sbrc', 'fanMode', 'Quiet', (s) => s[UNIT].fanMode],
    ['sbrc', 'brightness', 'High', (s) => s[UNIT].brightness],
    ['axt900', 'panelLock', true, (s) => s[UNIT].panelLock],
    ['mxcwncs', 'storageLock', true, (s) => s[UNIT].storageLock],
    ['mxwncs4', 'powerMode', 'Low', (s) => s[UNIT].powerMode],
  ]) {
    const r = await command(model, id, value);
    assert.ok(r.status < 300, `${model} ${id}: ${JSON.stringify(r.body)}`);
    await waitFor(() => read(state.get(`sim:${model}`)) === value, `${model} ${id}`);
  }
});

test('identify flashes each kind of charger, and stops', async () => {
  for (const [model, on, off] of [['sbrc', ADDR.FLASH, ADDR.STOP_FLASH], ['mxwndx4', KEY.FLASH, KEY.FLASH]]) {
    const { store } = getSimulation().unit(model);
    assert.ok((await command(model, 'identify', true)).status < 300);
    await waitFor(() => state.get(`sim:${model}`)[UNIT].identify === true, 'the button to light');
    assert.equal(store.get(on)[0], 1);
    store.set(off, u8(on === off ? 1 : 0));
    assert.ok((await command(model, 'identify', false)).status < 300);
    assert.equal(store.get(off)[0], on === off ? 0 : 1);
  }
});

const NETWORK = 'x.shure-battery.network';
const net = (model) => state.get(`sim:${model}`)[NETWORK];

test('an address is written whole and in order, in either dialect, and only when applied', async () => {
  // one of each dialect
  for (const [model, encrypted] of [['sbrc', false], ['axt900', true]]) {
    const fake = getSimulation().unit(model);
    assert.equal(fake.encrypted, encrypted);
    const sets = [];
    const onSet = ({ id, value }) => sets.push([id, value.toString('hex')]);
    fake.on('set', onSet);
    assert.equal(net(model).ipMode, 'Automatic (DHCP)');
    for (const [id, value] of [['ipMode', 'Manual'], ['ipAddress', '198.51.100.20'], ['subnetMask', '255.255.255.0']]) {
      assert.ok((await command(model, id, value)).status < 300, id);
      await waitFor(() => net(model)[id] === value, id);
    }
    // the gateway is still the old one, outside the new subnet
    await waitFor(() => /gateway/.test(net(model).networkStatus), 'the problem to show');
    assert.ok((await command(model, 'applyNetwork', true)).status >= 400);
    assert.ok((await command(model, 'gateway', '198.51.100.1')).status < 300);
    await waitFor(() => /^Ready/.test(net(model).networkStatus), 'the change to be ready');
    assert.deepEqual(sets, [], 'nothing is sent before it is applied');
    assert.ok((await command(model, 'applyNetwork', true)).status < 300);
    assert.deepEqual(sets, [[ADDR.STATIC_IP, 'c6336414'], [ADDR.STATIC_SUBNET, 'ffffff00'], [ADDR.STATIC_GATEWAY, 'c6336401'], [ADDR.IP_MODE, '01']]);
    await waitFor(() => net(model).currentIpAddress === '198.51.100.20' && net(model).currentIpMode === 'Manual' && net(model).networkStatus === 'Applied.', 'the new settings');
    sets.length = 0;
    await command(model, 'ipMode', 'Automatic (DHCP)');
    assert.ok((await command(model, 'applyNetwork', true)).status < 300);
    assert.deepEqual(sets, [[ADDR.IP_MODE, '00']], 'automatic needs only the mode');
    fake.off('set', onSet);
  }
});

test('a charger that leaves for its new address says where it went, and one that refuses is not called moved', async () => {
  const adapter = createMonitoringAdapter({ id: 'sim:mxwncs8', product: 'plugin:shure-battery/mxwncs8', config: {} }, {});
  let fatal = null;
  adapter.onFatal = (err) => { fatal = err.message; };
  await adapter.open();
  const fake = getSimulation().unit('mxwncs8');
  const set = (propertyId, value) => adapter.setProperty({ propertyId, value });
  await assert.rejects(set('applyNetwork', true), /no new network setting/);
  await assert.rejects(set('ipAddress', '300.1.1.1'), /not valid/);
  await set('ipMode', 'Manual');
  await set('ipAddress', '192.0.2.77');
  fake.rejectWrites = true;
  await assert.rejects(set('applyNetwork', true), /did not take/);
  fake.rejectWrites = false;
  assert.equal(fatal, null);
  await set('ipMode', 'Manual');
  await set('ipAddress', '192.0.2.77');
  fake.once('set', () => { fake.silent = true; });
  await set('applyNetwork', true);
  assert.match(fatal, /192\.0\.2\.77\. Remove it here/);
  fake.silent = false;
  await adapter.close();
});

test('a network change that cannot work is caught, and the byte order follows the charger', () => {
  const good = { mode: 'Manual', address: '192.0.2.50', subnet: '255.255.255.0', gateway: '192.0.2.1' };
  assert.equal(problemWith(good), null);
  assert.equal(problemWith({ ...good, gateway: '0.0.0.0' }), null);
  for (const bad of [{ address: '192.0.2.0' }, { address: '192.0.2.255' }, { address: '239.1.1.1' }, { address: '127.0.0.5' }, { subnet: '255.0.255.0' }, { subnet: '0.0.0.0' }, { subnet: '255.255.255.255' }, { gateway: '198.51.100.1' }, { gateway: '192.0.2.50' }, { address: null }]) {
    assert.ok(problemWith({ ...good, ...bad }), JSON.stringify(bad));
  }
  const unit = { ipMode: 0, ip: 0x320200c0, subnet: 0x00ffffff, gateway: 0 };
  assert.equal(isSwapped(unit, '192.0.2.50'), true);
  assert.equal(isSwapped({ ip: 0xc0000232 }, '192.0.2.50'), false);
  assert.equal(isSwapped(unit, '192.0.2.51'), null);
  assert.equal(networkOf(unit, true).current.address, '192.0.2.50');
  assert.equal(networkOf(unit, true).saved.address, '192.0.2.50', 'a manual address starts from the one in use');
  assert.equal(writesFor(good, true)[0][1].toString('hex'), '320200c0');
});

test('a bad value is refused before it reaches the charger, and an ignored one is not reported as done', async () => {
  const fake = getSimulation().unit('sbrc');
  const before = fake.counters.sets;
  for (const [id, value] of [['deviceName', 'much too long'], ['deviceName', ''], ['fanMode', 'Loud'], ['storageMode', 'yes']]) {
    assert.ok((await command('sbrc', id, value)).status >= 400, `${id}=${value}`);
  }
  assert.ok((await command('sbc840', 'fanMode', 'Auto')).status >= 400, 'a model without fans has no fan setting');
  assert.equal(fake.counters.sets, before);
  fake.rejectWrites = true;
  const r = await command('sbrc', 'fanMode', 'Auto');
  fake.rejectWrites = false;
  assert.ok(r.status >= 400);
  assert.equal(state.get('sim:sbrc')[UNIT].fanMode, 'Quiet');
  assert.throws(() => settingValue(modelById('mxwndx2'), 'deviceName', '-rack'), /start with/);
});

test('the flashing dots turn on and off once a second, only while one is flashing', async () => {
  const run = async (load) => {
    const adapter = createMonitoringAdapter({ id: 'sim:sbc220', product: 'plugin:shure-battery/sbc220', config: {} }, {});
    const seen = [];
    adapter.onState = (key, value) => { if (key === 'x.shure-battery.blink') seen.push(value.channels[0]); };
    const fake = getSimulation().unit('sbc220');
    for (let i = 0; i < 4; i += 1) for (const [id, value] of putBattery(fake.store, modelById('sbc220'), i, load)) fake.setLocal(id, value);
    await adapter.open();
    await delay(1700);
    await adapter.close();
    const count = seen.length;
    await delay(600);
    assert.equal(seen.length, count, 'and stop with the session');
    return seen;
  };
  const flashing = await run({ mode: 2, minutes: 30, charge: 70, health: 90, cycles: 1, temperature: 25 });
  assert.ok(flashing.length >= 3 && flashing.length <= 5, `${flashing.length} changes`);
  assert.ok(flashing.every((on, i) => i === 0 || on !== flashing[i - 1]), 'each the opposite of the last');
  assert.deepEqual(await run({ mode: 2, minutes: 90, charge: 20, health: 90, cycles: 1, temperature: 25 }), []);
});

test('a charger that ends its session is reported', async () => {
  const fake = getSimulation().unit('sbc840');
  fake.leave();
  await waitFor(async () => (await row('sim:sbc840'))?.status.status !== 'ok', 'the loss');
});

test('the optional notices follow the project setting while the charger is open', async () => {
  const adapter = createMonitoringAdapter({ id: 'sim:sbc441', product: 'plugin:shure-battery/sbc441', config: {}, alerts: { enabledKinds: [] } }, {});
  let list = [];
  adapter.onWarnings = (w) => { list = w; };
  await adapter.open();
  assert.ok(!list.some((w) => w.kind === 'bay-ready'));
  adapter.setAlertSettings({ enabledKinds: ['bay-ready'] });
  assert.ok(list.some((w) => w.id === 'bay-2-ready'));
  await adapter.close();
});

test('a setting the unit does not have is not offered', () => {
  const without = propertyDescriptors(modelById('sbrc'), (id) => id !== ADDR.FAN_MODE).map((p) => p.id);
  assert.ok(!without.includes('fanMode') && without.includes('storageMode'));
  for (const m of MODELS) {
    const ids = propertyDescriptors(m).map((p) => p.id);
    assert.equal(new Set(ids).size, ids.length, m.name);
  }
});

test('every bay has its own section in the settings, and every row reads a value that is published', () => {
  for (const m of MODELS) {
    const groups = propertyGroups(m).map((g) => g.id);
    for (let n = 1; n <= m.bays; n += 1) assert.ok(groups.includes(`bay${n}`));
    const rows = propertyDescriptors(m);
    assert.ok(rows.every((r) => r.scope === 'device'), 'the card is channel 0, which a channel setting cannot name');
    assert.ok(rows.every((r) => !r.group || groups.includes(r.group)), m.name);
    for (const { id, stateBinding } of rows.filter((r) => r.stateBinding?.path)) {
      let at = state.get(`sim:${m.id}`)[stateBinding.key];
      for (const step of stateBinding.path) { assert.ok(step in at, `${m.name} ${id}`); at = at[step]; }
    }
  }
});

test('a charger needs an IPv4 address', () => {
  assert.equal(resolveHost({ id: 'net:192.0.2.10' }), '192.0.2.10');
  assert.equal(resolveHost({ id: 'x', config: { host: ' 192.0.2.11 ' } }), '192.0.2.11');
  assert.throws(() => resolveHost({ id: 'x', config: { host: 'rack' } }), /IPv4/);
  assert.throws(() => resolveHost({ id: 'x' }), /needs an IP address/);
});
