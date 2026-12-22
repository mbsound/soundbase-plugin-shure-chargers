// The model table, the readings in words, and the manifest built from them.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MODELS, modelById, modelOf } from '../driver/chargers/models.js';
import { BLINK_KEY, buildProducts } from '../driver/chargers/products.js';
import { ADDR, KEY, decodeDockedList, encodeText, minutesToTarget, propertiesFor, text } from '../driver/chargers/properties.js';
import { bayViews, moduleName, rowOf, slotOfBay, warningsFor } from '../driver/chargers/view.js';

const manifest = JSON.parse(readFileSync(new URL('../soundbase-plugin.json', import.meta.url), 'utf8'));
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const sbrc = modelById('sbrc');
const state = (model, { unit = {}, slots = [], bays = [] } = {}) => ({
  unit,
  slots: Array.from({ length: model.slots }, (_, i) => slots[i] ?? {}),
  bays: Array.from({ length: model.bays }, (_, i) => bays[i] ?? {}),
});
const battery = (over) => ({ present: true, minutes: 85, mode: 2, charge: 46, health: 97, cycles: 38, temperature: 29, type: 3, error: 0, ...over });

test('every networked charger is a product, with its number of bays', () => {
  const bays = Object.fromEntries(manifest.products.map((p) => [p.model.name, p.traits.slotCount]));
  assert.deepEqual(bays, {
    SBRC: 8, AXT900: 8, SBC220: 8, SBC240: 8, SBC441: 4, SBC840: 8, SBC840M: 8, MXCWNCS: 10, SBC250: 2, SBC450: 4, SBC850: 8,
    MXWNCS2: 2, MXWNCS4: 4, MXWNCS8: 8, MXWNDX2: 2, MXWNDX4: 4, MXWNDX4G: 4, MXWNDX8: 8, MXWNDX8G: 8, MXWAPXD2: 2,
  });
});

test('the manifest is what the model table builds, and its version is the package version', () => {
  assert.deepEqual(manifest.products, buildProducts(), 'run npm run build:manifest');
  assert.equal(manifest.version, pkg.version);
  const choices = manifest.pluginConfigFields.find((f) => f.id === 'simulate').choices.map((c) => c.id);
  assert.deepEqual(choices, ['off', 'all', ...MODELS.map((m) => m.id)]);
});

test('a card is one row per bay, each with one dot at a time', () => {
  for (const { model, traits, layout } of manifest.products) {
    assert.equal(traits.channelCount, 1, 'one card per charger');
    const byBay = Map.groupBy(layout.channel, (n) => n.visibleWhen.bind);
    assert.equal(byBay.size, traits.slotCount, model.name);
    for (const nodes of byBay.values()) {
      assert.deepEqual(nodes.map((n) => [n.visibleWhen.equals, n.tone ?? null, n.bind === BLINK_KEY]), [
        ['low', 'destructive', false], ['half', 'destructive', true], ['nearly', 'success', true], ['full', 'success', false],
        ['fault', 'warning', false], ['empty', null, false], ['unknown', null, false],
      ]);
      for (const n of nodes) assert.equal(n.on === (n.bind === BLINK_KEY || n.visibleWhen.equals), Boolean(n.tone), 'a dot with a colour is lit, one without never is');
    }
    // SoundBase draws eight rows in the column; the footer line holds the two after them
    const shared = [...byBay.values()].filter(([n]) => n.region === 'footer').length;
    assert.equal(shared, Math.max(0, traits.slotCount - 8), model.name);
    assert.ok(shared <= 2);
  }
});

test('a charger is known by its device type first, then by its function tag', () => {
  const ids = MODELS.flatMap((m) => m.dcids);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.every((d) => /^[0-9A-F]{8}(-[0-9A-F]{4}){3}-[0-9A-F]{12}$/.test(d)));
  for (const m of MODELS) {
    for (const dcid of m.dcids) assert.equal(modelOf({ dcid, fctn: 'anything' }), m);
    assert.equal(modelOf({ dcid: null, fctn: m.fctn }), m);
  }
  assert.equal(modelOf({ fctn: 'AD4Q_RX' }), null);
  assert.equal(modelOf(null), null);
});

test('no property is asked for twice, and bays and slots step by 0x100', () => {
  for (const m of MODELS) {
    const ids = propertiesFor(m).map((p) => p.id);
    assert.equal(new Set(ids).size, ids.length, m.name);
  }
  const ids = propertiesFor(sbrc).map((p) => p.id);
  assert.ok(ids.includes(ADDR.MODE + 0x700) && !ids.includes(ADDR.MODE + 0x800));
  assert.ok(ids.includes(ADDR.SLOT_TYPE + 0x300) && !ids.includes(ADDR.SLOT_TYPE + 0x400));
  assert.ok(propertiesFor(modelById('mxwndx8')).some((p) => p.id === KEY.bayDevice(7)));
});

test('text survives the wire, and a wrong length is no text', () => {
  assert.equal(text(encodeText('Rack 1')), 'Rack 1');
  assert.equal(text(Buffer.from([0, 9, 65])), null);
});

test('an SBRC names the module behind every bay, two bays to a module', () => {
  const s = state(sbrc, { unit: { baysPerSlot: 2 }, slots: [{ type: 3 }, { type: 4 }, { type: 5 }, { type: 6 }] });
  assert.deepEqual(bayViews(sbrc, s).map((v) => v.module), ['SBC-AX', 'SBC-AX', 'SBM920', 'SBM920', 'SBM910', 'SBM910', 'SBM910M', 'SBM910M']);
  assert.equal(slotOfBay(sbrc, {}, 5), 2, 'and without being told how many bays a slot has');
  assert.equal(moduleName(sbrc, { type: 0 }), 'No Module');
  assert.equal(moduleName(sbrc, { type: 255 }), 'Unrecognized');
  assert.equal(moduleName(sbrc, { type: 77, typeName: 'New Module' }), 'New Module');
  assert.equal(moduleName(modelById('sbc840'), { type: 128 }), '');
});

test('each bay reads as its battery is', () => {
  const s = state(sbrc, {
    slots: [{ type: 3 }, { type: 3 }, { type: 0 }, { type: 3 }],
    bays: [battery(), battery({ mode: 0, minutes: 65529, charge: 100 }), { present: false, mode: 255 }, battery({ mode: 254, minutes: 65534, charge: null, error: 5 }), null, null, battery({ mode: 128, minutes: 65529, charge: 52 }), battery({ mode: 5 })],
  });
  const [charging, full, empty, broken, noModule, , stored, hot] = bayViews(sbrc, s);
  assert.deepEqual([charging.state, charging.timeToFull, charging.charge, charging.battery, charging.charging, charging.full], ['Charging', '1:25', 46, 'SB900', true, false]);
  assert.deepEqual([full.state, full.timeToFull, full.full], ['Full', '', true]);
  assert.deepEqual([empty.state, empty.occupied, empty.charge], ['Empty', false, null]);
  assert.deepEqual([broken.state, broken.fault, broken.error], ['Battery Error', true, 'Check Battery']);
  assert.equal(noModule.state, 'No Module');
  assert.deepEqual([stored.state, stored.full], ['Ready to Store', true]);
  assert.equal(hot.state, 'Hot');
});

test('above 999 a time is a notice, not minutes', () => {
  assert.deepEqual([0, 999, 1000, 65529, 65533, 65534, 65535, null].map(minutesToTarget), [0, 999, null, null, null, null, null, null]);
});

test('the dot goes by the charge', () => {
  const dotAt = (over) => rowOf(sbrc, bayViews(sbrc, state(sbrc, { slots: [{ type: 3 }], bays: [battery(over)] }))[0]).dot;
  assert.deepEqual([0, 49, 50, 89, 90, 99, 100].map((charge) => dotAt({ charge })), ['low', 'low', 'half', 'half', 'nearly', 'nearly', 'full']);
  assert.equal(dotAt({ mode: 0, charge: 99 }), 'full', 'the charger says it is full');
  assert.equal(dotAt({ mode: 128, charge: 52 }), 'half', 'ready to store is not full');
  assert.equal(dotAt({ mode: 5, charge: 60 }), 'fault');
  assert.equal(dotAt({ charge: null }), 'unknown');
});

test('a row is the dot, the charge and the time left', () => {
  const s = state(sbrc, {
    slots: [{ type: 3 }, { type: 3 }, { type: 3 }, { type: 0 }],
    bays: [battery(), battery({ mode: 0, minutes: 65529, charge: 100 }), battery({ mode: 254, minutes: 65534, charge: null, error: 5 }), battery({ mode: 5 }), { present: false, mode: 255 }, battery({ minutes: 65533, charge: 8 })],
  });
  const views = bayViews(sbrc, s);
  const rows = views.map((v) => rowOf(sbrc, v));
  assert.deepEqual(rows.map((r) => r.dot), ['low', 'full', 'fault', 'fault', 'empty', 'low', 'empty', 'empty']);
  assert.deepEqual(rows.slice(0, 3).map((r) => r.text), ['\u200746%\u20071:25', '100%\u20070:00', '\u2007\u2012\u2012%\u2007\u2012:\u2012\u2012']);
  assert.equal(rows[4].text.trim(), '', 'an empty bay says nothing');
  assert.equal(new Set([0, 1, 2, 3, 5].map((i) => rows[i].text.length)).size, 1, 'one width');
  assert.equal(rowOf(sbrc, views[0], true).text, '46\u2008\u20081:25');
  const ndx = modelById('mxwndx2');
  const [docked, silent] = bayViews(ndx, state(ndx), ['aa', 'bb'], (cid) => (cid === 'aa' ? { model: 'MXW2X', charge: 40, health: 95 } : null));
  assert.deepEqual(rowOf(ndx, docked), { dot: 'low', text: '\u200740%' });
  assert.equal(rowOf(ndx, silent).dot, 'unknown');
});

test('the faults are always said, the everyday notices only when asked for', () => {
  const s = state(sbrc, {
    unit: { overTemperature: true, biasError: true },
    slots: [{ type: 3 }, { type: 255 }],
    bays: [battery({ mode: 0 }), battery({ error: 4 }), battery({ mode: 5 })],
  });
  const views = bayViews(sbrc, s);
  assert.deepEqual(warningsFor(sbrc, s, views).map((w) => w.id), ['over-temperature', 'bias-error', 'slot-2-unrecognized', 'bay-2-fault']);
  const all = warningsFor(sbrc, s, views, ['bay-ready', 'bay-temperature']);
  assert.ok(all.some((w) => w.id === 'bay-1-ready') && all.some((w) => w.id === 'bay-3-temperature'));
  const kinds = new Set(manifest.alertKinds.map((k) => k.id));
  assert.ok(all.every((w) => kinds.has(w.kind) && !('channel' in w)), 'the card is the charger, so a notice is about the charger and names the bay');
});

test('a docking charger lists one component ID per bay, zeros for an empty one', () => {
  const id = Buffer.alloc(16, 0xaa);
  assert.deepEqual(decodeDockedList(Buffer.concat([id, Buffer.alloc(16)]), 2), ['aa'.repeat(16), null]);
  assert.equal(decodeDockedList(id, 2), null);
  const dock = modelById('sbc250');
  const views = bayViews(dock, state(dock), ['aa'.repeat(16), null], (cid) => (cid ? { model: 'ULXD8', name: 'Host', charge: 72, minutesToFull: 34 } : null));
  assert.deepEqual([views[0].state, views[0].device, views[0].timeToFull, views[1].state], ['Charging', 'Host', '0:34', 'Empty']);
  // docked, but not to be found on the network
  assert.deepEqual(bayViews(dock, state(dock), ['aa'.repeat(16), null])[0].state, 'Docked');
});
