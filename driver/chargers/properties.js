// The property map: every address or key the plugin reads or writes, with the
// codec for its value. Slots and bays repeat every 0x100.

export const STRIDE = 0x100;

export const uint = (v) => (v && v.length >= 1 && v.length <= 6 ? v.readUIntBE(0, v.length) : null);
export const int = (v) => (v && v.length >= 1 && v.length <= 6 ? v.readIntBE(0, v.length) : null);
export const bool = (v) => (v && v.length === 1 ? v[0] !== 0 : null);
/** Text, sent behind a 2-byte length that counts itself. */
export const text = (v) => {
  if (!v || v.length < 2 || v.readUInt16BE(0) !== v.length) return null;
  const nul = v.indexOf(0, 2);
  return v.toString('utf8', 2, nul < 0 ? v.length : nul);
};
export const encodeText = (s) => {
  const body = Buffer.from(String(s), 'utf8');
  const out = Buffer.alloc(2 + body.length);
  out.writeUInt16BE(out.length, 0);
  body.copy(out, 2);
  return out;
};
const u8 = (n) => Buffer.from([n & 0xff]);
/** A percentage; 254 (error) and 255 (unknown) read as null. */
export const percent = (v) => { const n = uint(v); return n !== null && n <= 100 ? n : null; };
/** Celsius, or null for the two values that mean no reading. */
const celsius = (v) => { const n = int(v); return n === null || n >= 0x7ffe ? null : n; };
/** A count or capacity; all ones means unknown. */
const known = (v) => { const n = uint(v); return n === null || n === 2 ** (8 * v.length) - 1 ? null : n; };
/** 16 bytes of component ID as hex; null for an empty bay. */
export const cid = (v) => (v && v.length === 16 && v.some((b) => b !== 0) ? v.toString('hex') : null);

export const ADDR = Object.freeze({
  MODEL: 0x01000000,
  SERIAL: 0x01000002,
  FIRMWARE: 0x01000009,
  NAME: 0x01000012,
  FLASH: 0x01000021,
  TEMPERATURE: 0x01000024,
  FAN_MODE: 0x01000025,
  SERVICE_FANS: 0x01000026,
  STOP_FLASH: 0x01000027,
  OVER_TEMPERATURE: 0x01000028,
  POWER_MODE: 0x01000034,
  IP_MODE: 0x01010101,
  IP: 0x01010102,
  SUBNET: 0x01010103,
  GATEWAY: 0x01010104,
  STATIC_IP: 0x01010105,
  STATIC_SUBNET: 0x01010106,
  STATIC_GATEWAY: 0x01010107,
  BRIGHTNESS: 0x010c0001,
  INVERT: 0x010c0002,
  PANEL_LOCK: 0x010c0010,
  DOCKED_LIST: 0x010d0001,
  STORAGE_MODE: 0x010e0002,
  BAYS_PER_SLOT: 0x010e0004,
  STORAGE_LOCK: 0x010e0005,
  BIAS_ERROR: 0x010e0010,
  INPUT_ERROR: 0x010e0011,
  GANG_LIMIT: 0x010e0012,
  SLOT_TYPE: 0x010e1000,
  SLOT_TYPE_NAME: 0x010e1001,
  PRESENT: 0x010e2000,
  MINUTES: 0x010e2001,
  MODE: 0x010e2002,
  CHARGE: 0x010e2003,
  CAPACITY: 0x010e2004,
  MAX_CAPACITY: 0x010e2005,
  CYCLES: 0x010e2006,
  BAY_TEMPERATURE: 0x010e2008,
  HEALTH: 0x010e200a,
  BARS: 0x010e200b,
  TYPE: 0x010e200c,
  TYPE_NAME: 0x010e200d,
  BAY_CID: 0x010e200e,
  ERRORS: 0x010e200f,
  GANG_MODEL: 0x010e3000,
  GANG_SERIAL: 0x010e3002,
  GANG_TEMPERATURE: 0x010e3024,
  GANG_OVER_TEMPERATURE: 0x010e3028,
});
export const KEY = Object.freeze({
  FLASH: 'GENERIC:FLASH',
  bayDevice: (bay) => `BATTERY:DEVICE_ID/BAT=${bay}`,
  bayLinkedName: (bay) => `ASSOCIATION:ASSOCIATED_DEVICE_NAME/BAT=${bay}`,
});

export const POWER_MODES = Object.freeze(['High', 'Low']);
export const BRIGHTNESS = Object.freeze({ 1: 'Low', 2: 'Medium', 3: 'High' });

const one = (field, id, decode) => ({ scope: 'unit', field, id, decode });

/**
 * Every property a model is asked for: `{ id, scope, index, field, decode }`,
 * `scope` being `unit`, `slot` or `bay` and `index` counting from 0. A unit
 * answers GET_FAIL for one it does not have, and it is then left out.
 */
export function propertiesFor(model) {
  const out = [
    one('model', ADDR.MODEL, text),
    one('serial', ADDR.SERIAL, text),
    ...(model.basic ? [] : [one('firmware', ADDR.FIRMWARE, text)]),
    one('name', ADDR.NAME, text),
    one('ipMode', ADDR.IP_MODE, uint),
    one('ip', ADDR.IP, uint),
    one('subnet', ADDR.SUBNET, uint),
    one('gateway', ADDR.GATEWAY, uint),
    one('staticIp', ADDR.STATIC_IP, uint),
    one('staticSubnet', ADDR.STATIC_SUBNET, uint),
    one('staticGateway', ADDR.STATIC_GATEWAY, uint),
  ];
  const slot = (field, base, decode) => {
    for (let i = 0; i < model.slots; i += 1) out.push({ scope: 'slot', index: i, field, id: base + i * STRIDE, decode });
  };
  const bay = (field, base, decode) => {
    for (let i = 0; i < model.bays; i += 1) out.push({ scope: 'bay', index: i, field, id: typeof base === 'function' ? base(i) : base + i * STRIDE, decode });
  };
  if (model.kind === 'battery' || model.docked === 'list') {
    out.push(one('temperature', ADDR.TEMPERATURE, int), one('overTemperature', ADDR.OVER_TEMPERATURE, bool));
  }
  if (model.fanModes) out.push(one('fanMode', ADDR.FAN_MODE, uint));
  if (model.serviceFans) out.push(one('serviceFans', ADDR.SERVICE_FANS, bool));
  if (model.frontPanel) out.push(one('brightness', ADDR.BRIGHTNESS, uint), one('invert', ADDR.INVERT, bool));
  if (model.panelLock) out.push(one('panelLock', ADDR.PANEL_LOCK, bool));
  if (model.powerMode) out.push(one('powerMode', ADDR.POWER_MODE, uint));
  if (model.kind === 'battery') {
    out.push(one('storageMode', ADDR.STORAGE_MODE, bool));
    if (!model.basic) out.push(one('baysPerSlot', ADDR.BAYS_PER_SLOT, uint));
    if (model.storageLock) out.push(one('storageLock', ADDR.STORAGE_LOCK, bool));
    if (model.powerErrors) out.push(one('biasError', ADDR.BIAS_ERROR, bool), one('inputError', ADDR.INPUT_ERROR, bool));
    if (model.gang) out.push(one('gangLimit', ADDR.GANG_LIMIT, bool));
    slot('type', ADDR.SLOT_TYPE, uint);
    if (!model.basic) slot('typeName', ADDR.SLOT_TYPE_NAME, text);
    if (model.gang) {
      slot('model', ADDR.GANG_MODEL, text);
      slot('serial', ADDR.GANG_SERIAL, text);
      slot('temperature', ADDR.GANG_TEMPERATURE, int);
      slot('overTemperature', ADDR.GANG_OVER_TEMPERATURE, bool);
    }
    bay('present', ADDR.PRESENT, bool);
    bay('minutes', ADDR.MINUTES, uint);
    bay('mode', ADDR.MODE, uint);
    bay('charge', ADDR.CHARGE, percent);
    bay('capacity', ADDR.CAPACITY, known);
    bay('maxCapacity', ADDR.MAX_CAPACITY, known);
    bay('cycles', ADDR.CYCLES, known);
    bay('temperature', ADDR.BAY_TEMPERATURE, celsius);
    bay('health', ADDR.HEALTH, percent);
    if (!model.basic) {
      bay('type', ADDR.TYPE, uint);
      bay('typeName', ADDR.TYPE_NAME, text);
      bay('error', ADDR.ERRORS, uint);
    }
  } else if (model.docked === 'list') {
    out.push(one('dockedList', ADDR.DOCKED_LIST, (v) => decodeDockedList(v, model.bays)));
  } else if (model.docked === 'bay') {
    bay('present', ADDR.PRESENT, bool);
    bay('cid', ADDR.BAY_CID, cid);
  } else if (model.docked === 'key') {
    bay('cid', KEY.bayDevice, cid);
    if (model.linkedNames) bay('linkedName', KEY.bayLinkedName, text);
  }
  return out;
}

/** The component ID in each bay, in bay order (null for an empty one); null when the list is not one per bay. */
export function decodeDockedList(value, bays) {
  if (!value || value.length !== bays * 16) return null;
  return Array.from({ length: bays }, (_, i) => cid(value.subarray(i * 16, (i + 1) * 16)));
}

/** The settings that can be written: the property, and the wire value of a setting (undefined when it is not one). */
export const SETTINGS = Object.freeze({
  name: { id: ADDR.NAME, encode: (v) => encodeText(v) },
  storageMode: { id: ADDR.STORAGE_MODE, encode: (v) => u8(v ? 1 : 0) },
  storageLock: { id: ADDR.STORAGE_LOCK, encode: (v) => u8(v ? 1 : 0) },
  fanMode: { id: ADDR.FAN_MODE, encode: u8 },
  brightness: { id: ADDR.BRIGHTNESS, encode: u8 },
  invert: { id: ADDR.INVERT, encode: (v) => u8(v ? 1 : 0) },
  panelLock: { id: ADDR.PANEL_LOCK, encode: (v) => u8(v ? 1 : 0) },
  powerMode: { id: ADDR.POWER_MODE, encode: u8 },
});

// --- what the codes mean -----------------------------------------------------

export const MODE = Object.freeze({ FULL: 0, CALCULATING: 1, NORMAL: 2, WARM: 3, WARM_FULL: 4, HOT: 5, COLD: 6, PRECHARGE: 7, PRECHARGE_FAIL: 8, STORED: 128, ERROR: 254, EMPTY: 255 });
export const MODE_LABELS = Object.freeze({
  0: 'Full', 1: 'Calculating', 2: 'Charging', 3: 'Warm', 4: 'Warm, Full', 5: 'Hot', 6: 'Cold', 7: 'Precharge', 8: 'Precharge Fail',
  128: 'Ready to Store', 129: 'Draining', 130: 'Drain Warm', 131: 'Drain Calc',
  251: 'Check Charger', 252: 'Error, Full', 253: 'Error, Full', 254: 'Battery Error', 255: 'Empty',
});
export const FULL_MODES = Object.freeze([0, 4]);
export const CHARGING_MODES = Object.freeze([1, 2, 3, 7]);
export const FAULT_MODES = Object.freeze([8, 251, 252, 253, 254]);
export const ERROR_LABELS = Object.freeze({
  1: 'Unknown Module', 2: 'Unknown Battery', 3: 'Deep Discharge Recovery Failed', 4: 'Charge Failed', 5: 'Check Battery', 6: 'Check Charger', 7: 'Communications Failed',
});
export const BATTERY_TYPES = Object.freeze({
  1: 'AXT902', 2: 'AXT901', 3: 'SB900', 4: 'SB920', 5: 'SB910', 6: 'SB910M', 7: 'SB9600',
  240: 'SB920 in handheld', 241: 'SB910 in bodypack', 242: 'Docked bodypack',
});
/** The four modules an SBRC takes, by the slot type each reports. */
export const SBRC_MODULES = Object.freeze({ 3: 'SBC-AX', 4: 'SBM920', 5: 'SBM910', 6: 'SBM910M' });
export const AXT900_MODULES = Object.freeze({ 1: 'Cylindrical', 2: 'Prismatic' });
export const SLOT_EMPTY = 0;
export const SLOT_UNRECOGNIZED = 255;

/** Minutes to go, or null: above 999 the value is a notice (full, calculating, error, no battery). */
export const minutesToTarget = (n) => (Number.isInteger(n) && n >= 0 && n < 1000 ? n : null);
/** `1:05` for 65. */
export const clockText = (minutes) => `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}`;

// --- transmitters in a bay -----------------------------------------------------

const minutes16 = (v) => { const n = uint(v); return n === null || n >= 65528 ? null : n; };
const kelvin = (v) => {
  const n = uint(v);
  if (n === null || n === 0 || n === 65535) return null;
  // whole kelvins from some firmware, tenths from other
  return Math.round((n < 2000 ? n : n / 10) - 273.15);
};
export const DOCKED_PROPS = Object.freeze({
  ulxd: [
    { field: 'name', id: ADDR.NAME, decode: text },
    { field: 'cycles', id: 0x010f0006, decode: known },
    { field: 'minutesToFull', id: 0x010f0007, decode: minutes16 },
    { field: 'capacity', id: 0x010f0008, decode: known },
    { field: 'health', id: 0x010f0009, decode: percent },
    { field: 'charge', id: 0x010f000d, decode: percent },
    { field: 'temperature', id: 0x010f000e, decode: kelvin },
    { field: 'maxCapacity', id: 0x010f000f, decode: known },
  ],
  mxw: [
    { field: 'name', id: ADDR.NAME, decode: text },
    { field: 'cycles', id: 0x010f0006, decode: known },
    { field: 'charge', id: 0x010f0008, decode: percent },
    { field: 'health', id: 0x010f0009, decode: percent },
  ],
});
