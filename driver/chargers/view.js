// What a charger's readings say in words: the card, the settings rows and the
// notices, all from the state in charger.js. Pure functions, no I/O.

import {
  AXT900_MODULES, BATTERY_TYPES, CHARGING_MODES, ERROR_LABELS, FAULT_MODES, FULL_MODES, MODE, MODE_LABELS,
  SBRC_MODULES, SLOT_EMPTY, SLOT_UNRECOGNIZED, clockText, minutesToTarget,
} from './properties.js';

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const isUnknown = (v) => v === null || v === undefined;

export const EMPTY_BAY = Object.freeze({
  state: '', occupied: false, charge: null, full: false, fault: false, error: '', timeToFull: '', health: null, cycles: null,
  temperature: null, capacity: '', battery: '', module: '', device: '', deviceModel: '', linkedName: '',
});

/** The slot a bay (from 0) belongs to: slots fill left to right. */
export const slotOfBay = (model, unit, bay) => {
  const perSlot = num(unit.baysPerSlot) || Math.max(1, Math.round(model.bays / Math.max(1, model.slots)));
  return Math.min(model.slots - 1, Math.floor(bay / perSlot));
};

/** The name of what is fitted in a slot, for the models whose slots take modules; '' for the others. */
export function moduleName(model, slot) {
  if (!model.modules || isUnknown(slot?.type)) return '';
  if (slot.type === SLOT_EMPTY) return 'No Module';
  if (slot.type === SLOT_UNRECOGNIZED) return 'Unrecognized';
  const names = model.id === 'sbrc' ? SBRC_MODULES : AXT900_MODULES;
  return names[slot.type] ?? (slot.typeName || `Type ${slot.type}`);
}

const capacityText = (now, max) => (isUnknown(now) ? '' : isUnknown(max) ? `${now} mAh` : `${now} / ${max} mAh`);

/** One bay of a charger that measures batteries itself. */
function batteryBay(model, state, index) {
  const bay = state.bays[index];
  const slot = state.slots[slotOfBay(model, state.unit, index)] ?? {};
  const view = { ...EMPTY_BAY, module: moduleName(model, slot) };
  const errorText = bay.error ? (ERROR_LABELS[bay.error] ?? `Error ${bay.error}`) : '';
  if (slot.type === SLOT_EMPTY) return { ...view, state: model.modules ? 'No Module' : 'Not Connected' };
  if (bay.present === false || bay.mode === MODE.EMPTY || isUnknown(bay.mode)) {
    return { ...view, state: errorText ? 'Error' : bay.present === undefined ? '' : bay.present ? 'Battery' : 'Empty', error: errorText, fault: Boolean(errorText) };
  }
  const minutes = minutesToTarget(bay.minutes);
  const fault = FAULT_MODES.includes(bay.mode) || Boolean(errorText);
  return {
    ...view,
    state: MODE_LABELS[bay.mode] ?? `Mode ${bay.mode}`,
    occupied: true,
    charge: num(bay.charge),
    charging: CHARGING_MODES.includes(bay.mode),
    full: FULL_MODES.includes(bay.mode) || bay.mode === MODE.STORED,
    ready: FULL_MODES.includes(bay.mode) ? 'full' : bay.mode === MODE.STORED ? 'stored' : null,
    extreme: bay.mode === MODE.HOT ? 'hot' : bay.mode === MODE.COLD ? 'cold' : null,
    fault,
    error: errorText || (FAULT_MODES.includes(bay.mode) ? MODE_LABELS[bay.mode] : ''),
    timeToFull: minutes === null || FULL_MODES.includes(bay.mode) ? '' : clockText(minutes),
    health: num(bay.health),
    cycles: num(bay.cycles),
    temperature: num(bay.temperature),
    capacity: capacityText(bay.capacity, bay.maxCapacity),
    battery: bay.type ? (BATTERY_TYPES[bay.type] ?? (bay.type === 255 ? 'Unrecognized' : bay.typeName || `Type ${bay.type}`)) : '',
  };
}

/** One bay of a docking charger: `info` is what the transmitter in it reports, null when it cannot be reached. */
function dockBay(state, index, cid, info) {
  const bay = state.bays[index];
  const view = { ...EMPTY_BAY, linkedName: bay.linkedName ?? '' };
  if (!cid) return { ...view, state: bay.present ? 'Docked' : 'Empty', occupied: bay.present === true };
  const charge = num(info?.charge);
  const minutes = num(info?.minutesToFull);
  const full = charge === 100;
  return {
    ...view,
    state: full ? 'Full' : minutes ? 'Charging' : 'Docked',
    occupied: true,
    charge,
    charging: !full && Boolean(minutes),
    full,
    ready: full ? 'full' : null,
    timeToFull: !full && minutes ? clockText(minutes) : '',
    health: num(info?.health),
    cycles: num(info?.cycles),
    temperature: num(info?.temperature),
    capacity: capacityText(info?.capacity, info?.maxCapacity),
    device: info?.name || info?.model || '',
    deviceModel: info?.model ?? '',
  };
}

/** Every bay's readings. `docked` and `infoOf` matter to docking chargers only. */
export const bayViews = (model, state, docked = [], infoOf = () => null) =>
  state.bays.map((_, i) => (model.kind === 'battery' ? batteryBay(model, state, i) : dockBay(state, i, docked[i], infoOf(docked[i]))));

const FIGURE_SPACE = '\u2007';
const FIGURE_DASH = '\u2012';
const COLON_SPACE = '\u2008';
const BLANK_CHARGE = `${FIGURE_SPACE.repeat(4)}${COLON_SPACE}`;
const BLANK_TIME = `${FIGURE_SPACE}${COLON_SPACE}${FIGURE_SPACE.repeat(2)}`;
const NO_TIME = `${FIGURE_DASH}:${FIGURE_DASH}${FIGURE_DASH}`;

/**
 * Which dot a bay's row has. A battery's is by its charge: low under 50 %, half
 * to 89 %, nearly to 99 %, then full; also full when the charger says it is.
 */
export function rowDot(view) {
  if (view.fault || view.extreme) return 'fault';
  if (!view.occupied) return 'empty';
  if (view.ready === 'full' || view.charge === 100) return 'full';
  if (view.charge === null) return 'unknown';
  return view.charge < 50 ? 'low' : view.charge < 90 ? 'half' : 'nearly';
}

/**
 * One bay as the card's row: its charge, then the time left to full. The
 * figures are padded to one width, so the dots of a card line up. `compact` is
 * for the line that two bays share, which has no room for the percent sign.
 */
export function rowOf(model, view, compact = false) {
  const dot = rowDot(view);
  if (dot === 'empty') return { dot, text: model.timeless ? BLANK_CHARGE : compact ? BLANK_TIME : `${BLANK_CHARGE}${FIGURE_SPACE}${BLANK_TIME}` };
  const charge = String(view.charge ?? FIGURE_DASH.repeat(2));
  const time = dot === 'full' ? '0:00' : (dot !== 'fault' && view.timeToFull) || NO_TIME;
  if (compact) return { dot, text: `${charge}${COLON_SPACE}${COLON_SPACE}${time}` };
  const padded = `${charge}%`.padStart(4, FIGURE_SPACE);
  return { dot, text: model.timeless ? padded : `${padded}${FIGURE_SPACE}${time}` };
}

/** What the card's dots and figures mean, in the order the settings list them. */
export function legendFor(model) {
  return [
    { id: 'red', label: 'Red', text: 'Under 50% charged' },
    { id: 'redFlashing', label: 'Red, Flashing', text: '50% to 89% charged' },
    { id: 'greenFlashing', label: 'Green, Flashing', text: '90% to 99% charged' },
    { id: 'green', label: 'Green', text: 'Fully charged' },
    { id: 'yellow', label: 'Yellow', text: model.kind === 'battery' ? 'Fault, or too hot or cold to charge' : 'Fault' },
    { id: 'off', label: 'Off', text: 'No battery' },
    { id: 'offDashes', label: 'Off, with Dashes', text: model.kind === 'battery' ? 'Battery in, charge not known' : 'Docked, but its battery cannot be read' },
    { id: 'figures', label: 'Numbers', text: model.timeless ? 'Charge' : 'Charge, then hours and minutes to full' },
  ];
}

/** The alert kinds that are said only when the project has them switched on. */
export const OPTIONAL_KINDS = Object.freeze(['bay-ready', 'bay-temperature']);

/** The conditions worth a notice, as contract warnings. */
export function warningsFor(model, state, views, enabledKinds = []) {
  const out = [];
  const { unit, slots } = state;
  const add = (id, kind, severity, label, message) => {
    if (OPTIONAL_KINDS.includes(kind) && !enabledKinds.includes(kind)) return;
    out.push({ id, kind, severity, label, message });
  };
  if (unit.overTemperature) add('over-temperature', 'over-temperature', 'critical', 'Charger over temperature', 'The charger is over temperature. Check its ventilation and let it cool.');
  if (unit.serviceFans) add('service-fans', 'charger-fault', 'warning', 'Fans need service', 'The charger reports that its fans need service.');
  if (unit.biasError) add('bias-error', 'charger-fault', 'warning', 'Charger power fault', 'The charger reports a switch bias error.');
  if (unit.inputError) add('input-error', 'charger-fault', 'warning', 'Charger power fault', 'The charger reports an input voltage error.');
  if (unit.gangLimit) add('gang-limit', 'charger-fault', 'warning', 'Too many chargers linked', 'More chargers are linked together than one power supply can run. Remove one.');
  slots.forEach((slot, i) => {
    if (slot.type === SLOT_UNRECOGNIZED) add(`slot-${i + 1}-unrecognized`, 'module-fault', 'warning', 'Module not recognized', `The charger does not recognize what is in slot ${i + 1}. Reseat it.`);
    if (slot.overTemperature) add(`slot-${i + 1}-over-temperature`, 'over-temperature', 'critical', 'Charger over temperature', `Linked charger ${i + 1} is over temperature. Check its ventilation and let it cool.`);
  });
  views.forEach((v, i) => {
    const bay = i + 1;
    if (v.fault) add(`bay-${bay}-fault`, 'bay-fault', 'warning', 'Battery fault', `Bay ${bay}: ${v.error}. Reseat the battery; if it stays, take it out of use.`);
    if (v.extreme) add(`bay-${bay}-temperature`, 'bay-temperature', 'info', `Battery too ${v.extreme}`, `Bay ${bay}: the battery is too ${v.extreme} to charge normally.`);
    if (v.ready) add(`bay-${bay}-ready`, 'bay-ready', 'info', v.ready === 'full' ? 'Battery full' : 'Battery ready to store', `Bay ${bay}: the battery is ${v.ready === 'full' ? 'full' : 'ready to store'}.`);
  });
  return out;
}
