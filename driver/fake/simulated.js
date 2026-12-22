// Simulated chargers: a fake unit per model, filled with a plausible load of
// batteries, and for the docking chargers the transmitters in their bays.

import { MODELS, modelById } from '../chargers/models.js';
import { ADDR, KEY, SETTINGS, STRIDE, encodeText } from '../chargers/properties.js';
import { FakeUnit, fakeCid } from './fake-unit.js';

const u8 = (n) => Buffer.from([n & 0xff]);
const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
const i16 = (n) => { const b = Buffer.alloc(2); b.writeInt16BE(n); return b; };
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const NO_CID = Buffer.alloc(16);

const EMPTY = { present: false, minutes: 65535, mode: 255, charge: 255, capacity: 0xffffffff, max: 0xffffffff, cycles: 0xffffffff, temperature: 0x7fff, health: 255, bars: 255, type: 0, typeName: '', error: 0 };
/** What the bays hold, in turn: charging, full, nearly there, empty, hot, faulty. */
const LOAD = [
  { mode: 2, minutes: 85, charge: 72, bars: 4, health: 97, cycles: 38, temperature: 29 },
  { mode: 0, minutes: 65529, charge: 100, bars: 5, health: 94, cycles: 61, temperature: 27 },
  { mode: 2, minutes: 12, charge: 93, bars: 5, health: 88, cycles: 140, temperature: 31 },
  null,
  { mode: 2, minutes: 140, charge: 9, bars: 1, health: 99, cycles: 4, temperature: 26 },
  { mode: 5, minutes: 65533, charge: 60, bars: 3, health: 81, cycles: 212, temperature: 61 },
  { mode: 0, minutes: 65529, charge: 100, bars: 5, health: 91, cycles: 77, temperature: 27 },
  { mode: 254, minutes: 65534, charge: 254, bars: 254, health: 255, cycles: 390, temperature: 28, error: 5 },
];
/** SBRC modules left to right: SBC-AX, SBM920, SBM910, SBM910M. */
const SBRC_SLOTS = [{ type: 3, name: 'SBC-AX', battery: 3, batteryName: 'SB900' }, { type: 4, name: 'SBM920', battery: 4, batteryName: 'SB920' }, { type: 5, name: 'SBM910', battery: 5, batteryName: 'SB910' }, { type: 6, name: 'SBM910M', battery: 6, batteryName: 'SB910M' }];
const FIXED_SLOT = {
  sbc220: { type: 133, battery: 3, batteryName: 'SB900' }, sbc240: { type: 129, battery: 240, batteryName: 'SB920' }, sbc441: { type: 134, battery: 5, batteryName: 'SB910' },
  sbc840: { type: 128, battery: 4, batteryName: 'SB920' }, sbc840m: { type: 130, battery: 6, batteryName: 'SB910M' }, mxcwncs: { type: 132, battery: 7, batteryName: 'SB9600' },
};
const slotFor = (model, i) => {
  if (model.id === 'sbrc') return SBRC_SLOTS[i];
  if (model.id === 'axt900') return { type: 1 + (i % 2), battery: 0 };
  // two chargers linked together
  if (model.gang && i > 1) return { type: 0, name: '' };
  return { name: model.name, ...FIXED_SLOT[model.id] };
};

/** Fills one bay of a battery charger. `bay` is `{ mode, minutes, charge, … }`, null for empty. */
export function putBattery(store, model, index, bay) {
  const b = { ...EMPTY, ...(bay ? { present: true, capacity: Math.round((13 * bay.charge * bay.health) / 100), max: Math.round(13 * bay.health), ...bay } : {}) };
  if (bay && bay.charge > 100) Object.assign(b, { capacity: 0xffffffff, max: 0xffffffff });
  const at = (base) => base + index * STRIDE;
  const values = [
    [ADDR.PRESENT, u8(b.present ? 1 : 0)], [ADDR.MINUTES, u32(b.minutes)], [ADDR.MODE, u8(b.mode)], [ADDR.CHARGE, u8(b.charge)],
    [ADDR.CAPACITY, u32(b.capacity)], [ADDR.MAX_CAPACITY, u32(b.max)], [ADDR.CYCLES, u32(b.cycles)], [ADDR.BAY_TEMPERATURE, i16(b.temperature)],
    [ADDR.HEALTH, u8(b.health)], [ADDR.BARS, u8(b.bars)],
    ...(model.basic ? [] : [[ADDR.TYPE, u8(b.type)], [ADDR.TYPE_NAME, encodeText(b.typeName)], [ADDR.ERRORS, u32(b.error)]]),
  ];
  return values.map(([base, value]) => { store.set(at(base), value); return [at(base), value]; });
}

/** The address a simulated charger says it was given: 192.0.2.101 and up. */
const simulatedIp = (model) => 0xc0000265 + MODELS.indexOf(model);
const NETWORK_WRITES = [ADDR.STATIC_IP, ADDR.STATIC_SUBNET, ADDR.STATIC_GATEWAY, ADDR.IP_MODE];

/** Puts new network settings to use, as a charger does; a simulated one stays where it is. */
function followNetwork(fake, model) {
  fake.on('set', ({ id }) => {
    if (!NETWORK_WRITES.includes(id)) return;
    setImmediate(() => {
      const manual = fake.store.get(ADDR.IP_MODE)[0] === 1;
      fake.setLocal(ADDR.IP, manual ? fake.store.get(ADDR.STATIC_IP) : u32(simulatedIp(model)));
      fake.setLocal(ADDR.SUBNET, manual ? fake.store.get(ADDR.STATIC_SUBNET) : u32(0xffffff00));
      fake.setLocal(ADDR.GATEWAY, manual ? fake.store.get(ADDR.STATIC_GATEWAY) : u32(0xc0000201));
    });
  });
}

/** Everything a charger holds, with `cids` docked (hex or null, one per bay). */
export function storeFor(model, cids = []) {
  const store = new Map([
    [ADDR.MODEL, encodeText(model.name)], [ADDR.SERIAL, encodeText('0000000001')], [ADDR.NAME, encodeText(model.nameMax > 8 ? `${model.name}-1` : 'Charger')],
    [ADDR.FLASH, u8(0)], [ADDR.STOP_FLASH, u8(0)],
    [ADDR.IP_MODE, u8(0)], [ADDR.IP, u32(simulatedIp(model))], [ADDR.SUBNET, u32(0xffffff00)], [ADDR.GATEWAY, u32(0xc0000201)],
    [ADDR.STATIC_IP, u32(0)], [ADDR.STATIC_SUBNET, u32(0)], [ADDR.STATIC_GATEWAY, u32(0)],
  ]);
  const set = (addr, value) => store.set(addr, value);
  if (!model.basic) set(ADDR.FIRMWARE, encodeText('1.0.0'));
  if (model.kind === 'battery' || model.docked === 'list') { set(ADDR.TEMPERATURE, u8(33)); set(ADDR.OVER_TEMPERATURE, u8(0)); }
  if (model.fanModes) set(ADDR.FAN_MODE, u8(0));
  if (model.serviceFans) set(ADDR.SERVICE_FANS, u8(0));
  if (model.frontPanel) { set(ADDR.BRIGHTNESS, u8(2)); set(ADDR.INVERT, u8(0)); }
  if (model.panelLock) set(ADDR.PANEL_LOCK, u8(0));
  if (model.powerMode) set(ADDR.POWER_MODE, u8(0));
  if (model.identify !== 'flash') { set(KEY.FLASH, u8(0)); store.delete(ADDR.FLASH); store.delete(ADDR.STOP_FLASH); }
  if (model.kind === 'battery') {
    const perSlot = Math.round(model.bays / model.slots);
    set(ADDR.STORAGE_MODE, u8(0));
    if (!model.basic) set(ADDR.BAYS_PER_SLOT, u8(perSlot));
    if (model.storageLock) set(ADDR.STORAGE_LOCK, u8(0));
    if (model.powerErrors) { set(ADDR.BIAS_ERROR, u8(0)); set(ADDR.INPUT_ERROR, u8(0)); }
    if (model.gang) set(ADDR.GANG_LIMIT, u8(0));
    for (let i = 0; i < model.slots; i += 1) {
      const slot = slotFor(model, i);
      set(ADDR.SLOT_TYPE + i * STRIDE, u8(slot.type));
      if (!model.basic) set(ADDR.SLOT_TYPE_NAME + i * STRIDE, encodeText(slot.name));
      if (model.gang) {
        const on = slot.type !== 0;
        set(ADDR.GANG_MODEL + i * STRIDE, encodeText(on ? model.name : ''));
        set(ADDR.GANG_SERIAL + i * STRIDE, encodeText(on ? `000000000${i + 1}` : ''));
        set(ADDR.GANG_TEMPERATURE + i * STRIDE, u8(on ? 31 + i : 0));
        set(ADDR.GANG_OVER_TEMPERATURE + i * STRIDE, u8(0));
      }
      for (let b = i * perSlot; b < (i + 1) * perSlot; b += 1) {
        const load = slot.type === 0 ? null : LOAD[b % LOAD.length];
        putBattery(store, model, b, load && { ...load, type: slot.battery, typeName: slot.batteryName });
      }
    }
  } else {
    const raw = Array.from({ length: model.bays }, (_, i) => (cids[i] ? Buffer.from(cids[i], 'hex') : NO_CID));
    if (model.docked === 'list') set(ADDR.DOCKED_LIST, Buffer.concat(raw));
    raw.forEach((id, i) => {
      if (model.docked === 'bay') { set(ADDR.PRESENT + i * STRIDE, u8(cids[i] ? 1 : 0)); set(ADDR.BAY_CID + i * STRIDE, id); }
      if (model.docked === 'key') { set(KEY.bayDevice(i), id); if (model.linkedNames) set(KEY.bayLinkedName(i), encodeText(cids[i] ? `Mic-${i + 1}` : '')); }
    });
  }
  return store;
}

const DOCK_LOAD = [{ name: 'Podium', charge: 72, minutes: 34 }, { name: 'Host', charge: 100, minutes: 65529 }, null, { name: 'Guest', charge: 18, minutes: 121 }];
const dockTypes = (model) => (model.docked === 'list' ? ['ULXD8_TX', 'ULXD6_TX'] : model.id.startsWith('mxwncs') ? ['MXW_GMT', 'MXW_BMT'] : ['MXWN_GMT', 'MXWN_BMT']);
const dockedStore = (load, ulxd) =>
  new Map(
    ulxd
      ? [[ADDR.NAME, encodeText(load.name)], [0x010f0003, u8(Math.ceil(load.charge / 20))], [0x010f0006, u16(44)], [0x010f0007, u16(load.minutes)], [0x010f0008, u16(13 * load.charge)], [0x010f0009, u8(95)], [0x010f000d, u8(load.charge)], [0x010f000e, u16(3012)], [0x010f000f, u16(1300)]]
      : [[ADDR.NAME, encodeText(load.name)], [0x010f0006, u16(44)], [0x010f0008, u8(load.charge)], [0x010f0009, u8(95)]]
  );

/** The simulated chargers, by model id. Every other model speaks the encrypted dialect. */
export class SimulatedChargers {
  constructor(ids) {
    this.models = ids.map(modelById).filter(Boolean);
    this.units = []; // { model, fake, host }
    this.docked = new Map(); // cid hex -> fake
    this.sessionOptions = { localIp: '127.0.0.1', multicast: false, advertPulses: 1, advertGapMs: 0, joinDelayMs: 0, writeGateMs: 0, sendGapMs: 1, connectTimeoutMs: 5000, requestTimeoutMs: 1000, slpPort: 0 };
  }

  async start() {
    let serial = 1;
    for (const [n, model] of this.models.entries()) {
      const encrypted = n % 2 === 1;
      const cids = [];
      if (model.kind === 'dock') {
        for (let b = 0; b < model.bays; b += 1) {
          const load = DOCK_LOAD[b % DOCK_LOAD.length];
          if (!load) { cids.push(null); continue; }
          const cid = fakeCid(0x100 + (serial += 1));
          const fctn = dockTypes(model)[b % 2];
          const fake = await new FakeUnit({ cid, fctn, encrypted, store: dockedStore(load, model.docked === 'list') }).listen();
          this.docked.set(cid.toString('hex'), fake);
          cids.push(cid.toString('hex'));
        }
      }
      const store = storeFor(model, cids);
      const fake = await new FakeUnit({
        cid: fakeCid(n + 1), fctn: model.fctn, dcid: model.dcids[0], encrypted, store,
        writable: new Set([...Object.values(SETTINGS).map((s) => s.id), ...NETWORK_WRITES, KEY.FLASH]), writeOnly: new Set([ADDR.FLASH, ADDR.STOP_FLASH]),
      }).listen();
      followNetwork(fake, model);
      this.units.push({ model, fake, host: `127.0.40.${MODELS.indexOf(model) + 1}` });
    }
  }

  unit(id) {
    return this.units.find((u) => u.model.id === id)?.fake ?? null;
  }

  endpoint(id) {
    return this.unit(id)?.endpoint ?? null;
  }

  lookupCid(cid) {
    return this.docked.get(cid)?.endpoint ?? null;
  }

  async stop() {
    await Promise.all([...this.units.map((u) => u.fake), ...this.docked.values()].map((f) => f.stop()));
    this.units = [];
    this.docked.clear();
  }
}
