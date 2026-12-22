// Shure networked battery chargers, on the SoundBase plugin contract.
//
// One charger is one device and one card, with a row for each bay. The driver
// (driver/chargers) holds the session and the readings; this file turns them
// into state, settings and notices.

import { HttpError } from '@soundbase/plugin-shell';
import { SlpBrowser, slpDiscover } from './driver/acn/slp.js';
import { Charger } from './driver/chargers/charger.js';
import { DockMonitor } from './driver/chargers/docked.js';
import { MODELS, modelById, modelOf } from './driver/chargers/models.js';
import { BAYS_KEY, BLINK_KEY, CARD_CHANNEL, COLUMN_ROWS, FLASHING, LEGEND_KEY, NETWORK_KEY, PLUGIN_ID, ROWS_KEY, UNIT_KEY, layoutFor, productId } from './driver/chargers/products.js';
import { AUTOMATIC, MANUAL, NETWORK_IDS, isChange, isSubnetMask, isSwapped, networkOf, problemWith, writesFor } from './driver/chargers/network.js';
import { BRIGHTNESS, POWER_MODES, SETTINGS } from './driver/chargers/properties.js';
import { EMPTY_BAY, bayViews, legendFor, moduleName, rowOf, warningsFor } from './driver/chargers/view.js';
import { delay, interfaceAddress, isIpv4, localAddresses, onLocalSubnet, parseAddressList } from './driver/netutil.js';

const NET_ID_PREFIX = 'net:';
const SIM_ID_PREFIX = 'sim:';
const BROWSE_IDLE_MS = 90_000;
const FIND_MS = 6000;
const DEFAULT_REFRESH_MS = 15_000;
const MIN_REFRESH_MS = 5000;
const MAX_REFRESH_MS = 120_000;
/** Changes arriving together are published together. */
const PUBLISH_MS = 60;
/** How long a flashing dot stays on, and then off. */
const BLINK_MS = 500;
/** Consecutive refreshes with no answer before the charger is reported lost. */
const SILENT_REFRESHES = 2;

const env = (name) => process.env[name];
const log = (level, message) => {
  if (level === 'debug' && env('SB_BATTERY_DEBUG') !== '1') return;
  process.stderr.write(`[${PLUGIN_ID}] [${level}] ${message}\n`);
};
const quiet = (promise) => promise.catch((err) => log('debug', err.message));

// ---------------------------------------------------------------------------
// the simulator
// ---------------------------------------------------------------------------

let simulation = null; // SimulatedChargers, once asked for
let simulationKey = null;
let simulationWork = Promise.resolve();

const simulatedIds = (pluginConfig) => {
  const wanted = env('SB_BATTERY_SIMULATE') || pluginConfig?.simulate || 'off';
  if (wanted === 'all') return MODELS.map((m) => m.id);
  return modelById(wanted) ? [wanted] : [];
};

/** Brings the simulated chargers in line with the setting. One change at a time. */
function ensureSimulation(ids) {
  simulationWork = simulationWork.catch(() => {}).then(async () => {
    const key = ids.join(',');
    if (key === simulationKey) return;
    await simulation?.stop();
    simulation = null;
    simulationKey = null;
    if (ids.length) {
      const { SimulatedChargers } = await import('./driver/fake/simulated.js');
      const next = new SimulatedChargers(ids);
      await next.start();
      simulation = next;
      log('info', `simulating ${ids.join(', ')}`);
    }
    simulationKey = key;
  });
  return simulationWork;
}

/** The running simulation, for tests; null when it is off. */
export const getSimulation = () => simulation;

// ---------------------------------------------------------------------------
// discovery
// ---------------------------------------------------------------------------

let browser = null;
let lastDiscoverAt = 0;
let openDevices = 0;
let warnedAdapter = null;
/** Address -> what to tell the user, for a charger that was sent to another one. */
const movedAway = new Map();

/** The addresses to ask on: null for every adapter, none when the chosen one is not here. */
function browseInterfaces(pluginConfig) {
  const wanted = String(pluginConfig?.networkInterface ?? '').trim();
  if (!wanted) return null;
  const address = interfaceAddress(wanted);
  if (!address && warnedAdapter !== wanted) log('warn', `the network adapter "${wanted}" is not on this computer; discovery waits until it is, or the setting is changed`);
  warnedAdapter = address ? null : wanted;
  return address ? [address] : [];
}

function ensureBrowser(pluginConfig) {
  if (env('SB_BATTERY_NO_DISCOVERY') === '1') return null;
  const targets = parseAddressList(pluginConfig?.addresses);
  if (!browser) {
    browser = new SlpBrowser({ targets, localIps: browseInterfaces(pluginConfig), filter: (advert) => modelOf(advert) !== null, log });
    browser.on('found', (u) => log('info', `found ${modelOf(u).name} at ${u.ip}:${u.port}`));
    browser.on('lost', (u) => log('info', `lost ${modelOf(u).name} at ${u.ip}`));
  } else {
    browser.setTargets(targets);
    browser.setInterfaces(browseInterfaces(pluginConfig));
  }
  browser.start();
  return browser;
}

const stopIdleBrowser = () => {
  // an open docking charger looks its transmitters up in the browse
  if (browser && !openDevices && Date.now() - lastDiscoverAt > BROWSE_IDLE_MS) browser.stop();
};

/** What the browse has heard from lately. Returns at once; the shell polls it. */
export async function discoverDevices(pluginConfig = {}) {
  lastDiscoverAt = Date.now();
  await ensureSimulation(simulatedIds(pluginConfig));
  const found = (simulation?.units ?? []).map(({ model, fake, host }) => ({
    id: `${SIM_ID_PREFIX}${model.id}`,
    name: `${model.name} (simulated)`,
    product: productId(model),
    // one address each, as the host keeps one device per address; it is a label only
    transport: { kind: 'simulated', host, port: fake.port },
    config: { host, simulated: true },
  }));
  const browse = ensureBrowser(pluginConfig);
  setTimeout(stopIdleBrowser, BROWSE_IDLE_MS + 1000).unref?.();
  for (const advert of browse?.devices() ?? []) {
    const model = modelOf(advert);
    found.push({
      id: `${NET_ID_PREFIX}${advert.ip}`,
      name: `${model.name} (${advert.ip})`,
      product: productId(model),
      transport: { kind: 'network', host: advert.ip, port: advert.port },
      config: { host: advert.ip },
    });
  }
  return found;
}

/** Stops the browse and the simulator (tests and shutdown). */
export async function shutdownDiscovery() {
  browser?.stop();
  browser = null;
  await ensureSimulation([]);
}

/** The charger's address: the configured one, else the one in a `net:` id. */
export function resolveHost(device) {
  const configured = String(device?.config?.host ?? '').trim();
  const id = String(device?.id ?? '');
  const host = configured || (id.startsWith(NET_ID_PREFIX) ? id.slice(NET_ID_PREFIX.length) : '');
  if (!host) throw new Error('A charger needs an IP address (the "IP address" field).');
  if (!isIpv4(host)) throw new Error(`"${host}" is not an IPv4 address.`);
  return host;
}

/** The charger's advert, from the browse when it has one and by asking the address when not. */
async function findCharger(host, pluginConfig) {
  const known = browser?.lookup(host);
  if (known) return known;
  const replies = await slpDiscover({ targets: [host], localIp: browseInterfaces(pluginConfig) ?? undefined, timeoutMs: FIND_MS, stopWhenTargetsAnswer: true, log });
  return replies.find((r) => (r.ip === host || r.from === host) && r.cid) ?? null;
}

// ---------------------------------------------------------------------------
// settings
// ---------------------------------------------------------------------------

/** The titled sections of a charger's settings dialog: one for every bay among them. */
export const propertyGroups = (model) => [
  { id: 'legend', label: 'Dot Colors' },
  ...(model.modules ? [{ id: 'modules', label: 'Modules' }] : []),
  ...(model.gang ? [{ id: 'linked', label: 'Linked Chargers', collapsed: true }] : []),
  ...Array.from({ length: model.bays }, (_, i) => ({ id: `bay${i + 1}`, label: `Bay ${i + 1}`, collapsed: true })),
  ...(model.frontPanel || model.panelLock ? [{ id: 'panel', label: 'Front Panel', collapsed: true }] : []),
  { id: 'network', label: 'Network', collapsed: true },
  { id: 'status', label: 'Status', collapsed: true },
];

const text = { type: 'string' };
const number = (unit, min, max) => ({ type: 'number', min, max, step: 1, ...(unit ? { unit } : {}) });

/** What the settings dialog lists for one bay. */
function bayRows(model, bay) {
  const measures = model.kind === 'battery';
  const detailed = measures || model.docked === 'list';
  return [
    ...(model.modules ? [bay('module', 'Module', text)] : []),
    ...(measures ? [] : [bay('device', 'Device', text), bay('deviceModel', 'Model', text)]),
    bay('state', 'State', text),
    bay('charge', 'Charge', number('%', 0, 100)),
    ...(model.timeless ? [] : [bay('timeToFull', 'Time Left', text)]),
    bay('health', 'Health', number('%', 0, 100)),
    bay('cycles', 'Cycles', number(null, 0, 0xffffffff)),
    ...(detailed ? [bay('temperature', 'Temperature', number('°C', -40, 200)), bay('capacity', 'Capacity', text)] : []),
    ...(measures && !model.basic ? [bay('battery', 'Battery', text)] : []),
    ...(measures ? [bay('error', 'Error', text)] : []),
    ...(model.linkedNames ? [bay('linkedName', 'Linked Microphone', text)] : []),
  ];
}

/** The network rows: what is in use, then a change to it, which nothing sends until it is applied. */
function networkRows() {
  const row = (id, label, value, extra) => ({ id, label, scope: 'device', stateBinding: { key: NETWORK_KEY, path: [id] }, value, group: 'network', ...extra });
  const shown = { access: 'readOnly' };
  const manual = { access: 'readWrite', visibleWhen: { property: 'ipMode', in: [MANUAL] } };
  return [
    row('currentIpMode', 'Current IP Mode', text, shown),
    row('currentIpAddress', 'Current IP Address', text, shown),
    row('currentSubnetMask', 'Current Subnet Mask', text, shown),
    row('currentGateway', 'Current Gateway', text, shown),
    row('ipMode', 'New IP Mode', { type: 'enum', options: [AUTOMATIC, MANUAL] }, { access: 'readWrite' }),
    row('ipAddress', 'New IP Address', { type: 'string', format: 'ipv4' }, manual),
    row('subnetMask', 'New Subnet Mask', { type: 'string', format: 'subnetMask' }, manual),
    row('gateway', 'New Gateway', { type: 'string', format: 'ipv4' }, manual),
    row('networkStatus', 'Change', text, shown),
    row('applyNetwork', 'Apply New Settings', { type: 'boolean' }, { access: 'readWrite', effects: ['communicationRestart'] }),
  ];
}
const DRAFT_FIELDS = { ipMode: 'mode', ipAddress: 'address', subnetMask: 'subnet', gateway: 'gateway' };

/** The rows a charger's settings dialog has. `has` says whether the unit answers for a property. */
export function propertyDescriptors(model, has = () => true) {
  const unit = (id, label, value, extra = {}) => ({ id, label, scope: 'device', access: 'readWrite', stateBinding: { key: UNIT_KEY, path: [id] }, value, ...extra });
  const shown = (id, label, value, group) => unit(id, label, value, { access: 'readOnly', group });
  const bay = (n) => (id, label, value) => ({ id: `bay${n}${id[0].toUpperCase()}${id.slice(1)}`, label, scope: 'device', access: 'readOnly', stateBinding: { key: BAYS_KEY, path: [`bay${n}`, id] }, value, group: `bay${n}` });
  const can = (setting) => has(SETTINGS[setting].id);
  const measures = model.kind === 'battery';
  const slots = Array.from({ length: model.slots }, (_, i) => i + 1);
  return [
    { id: 'deviceName', label: 'Device Name', scope: 'device', access: 'readWrite', stateBinding: { key: 'deviceName' }, value: { type: 'string', minLength: 1, maxLength: model.nameMax, ...(model.namePattern ? { pattern: model.namePattern } : {}) } },
    { id: 'identify', label: 'Identify', role: 'identify', scope: 'device', access: 'readWrite', stateBinding: { key: UNIT_KEY, path: ['identify'] }, value: { type: 'boolean' } },
    ...(measures && can('storageMode') ? [{ id: 'storageMode', label: 'Storage Mode', scope: 'device', access: 'readWrite', stateBinding: { key: 'storageMode' }, value: { type: 'boolean' } }] : []),
    ...(model.storageLock && can('storageLock') ? [unit('storageLock', 'Disable Storage Button', { type: 'boolean' })] : []),
    ...(model.fanModes && can('fanMode') ? [unit('fanMode', 'Fan', { type: 'enum', options: [...model.fanModes] })] : []),
    ...(model.powerMode && can('powerMode') ? [unit('powerMode', 'Power Mode', { type: 'enum', options: [...POWER_MODES] })] : []),
    ...legendFor(model).map(({ id, label }) => ({ id: `legend${id[0].toUpperCase()}${id.slice(1)}`, label, scope: 'device', access: 'readOnly', stateBinding: { key: LEGEND_KEY, path: [id] }, value: text, group: 'legend' })),
    ...(model.modules ? slots.map((n) => shown(`module${n}`, `Slot ${n}`, text, 'modules')) : []),
    ...(model.gang ? slots.flatMap((n) => [shown(`charger${n}`, `Charger ${n}`, text, 'linked'), shown(`chargerTemperature${n}`, `Charger ${n} Temperature`, number('°C', -128, 127), 'linked')]) : []),
    ...(model.frontPanel && can('brightness') ? [unit('brightness', 'Display Brightness', { type: 'enum', options: Object.values(BRIGHTNESS) }, { group: 'panel' })] : []),
    ...(model.frontPanel && can('invert') ? [unit('invert', 'Invert Display', { type: 'boolean' }, { group: 'panel' })] : []),
    ...(model.panelLock && can('panelLock') ? [unit('panelLock', 'Panel Lock', { type: 'boolean' }, { group: 'panel' })] : []),
    ...(NETWORK_IDS.every(has) ? networkRows() : []),
    ...(measures || model.docked === 'list' ? [shown('temperature', 'Charger Temperature', number('°C', -128, 127), 'status')] : []),
    shown('serial', 'Serial Number', text, 'status'),
    ...(model.basic ? [] : [shown('firmware', 'Firmware', text, 'status')]),
    ...Array.from({ length: model.bays }, (_, i) => bayRows(model, bay(i + 1))).flat(),
  ];
}

const bad = (message) => new HttpError(400, 'bad_value', message);

/** The wire value of a setting, or a 400 that says what it takes. */
export function settingValue(model, propertyId, value) {
  const choice = (options) => {
    const i = options.indexOf(value);
    if (i < 0) throw bad(`${propertyId} takes one of: ${options.join(', ')}`);
    return i;
  };
  switch (propertyId) {
    case 'deviceName': {
      const name = String(value ?? '').trim();
      if (!name) throw bad('The name cannot be empty.');
      if (name.length > model.nameMax) throw bad(`The name can be up to ${model.nameMax} characters.`);
      if (model.namePattern && !new RegExp(model.namePattern).test(name)) throw bad('The name can use letters, digits and hyphens, and must start with a letter or digit.');
      if (!/^[\x20-\x7e]+$/.test(name)) throw bad('The name can use plain letters, digits and punctuation.');
      return { setting: 'name', value: name };
    }
    case 'storageMode':
    case 'storageLock':
    case 'invert':
    case 'panelLock':
      if (typeof value !== 'boolean') throw bad(`${propertyId} is on or off.`);
      return { setting: propertyId, value };
    case 'fanMode':
      return { setting: propertyId, value: choice(model.fanModes ?? []) };
    case 'powerMode':
      return { setting: propertyId, value: choice(POWER_MODES) };
    case 'brightness':
      return { setting: propertyId, value: choice(Object.values(BRIGHTNESS)) + 1 };
    default:
      throw new HttpError(404, 'unknown_property', `${propertyId} is not a setting of this charger`);
  }
}

// ---------------------------------------------------------------------------
// one charger
// ---------------------------------------------------------------------------

class ChargerAdapter {
  constructor(device, pluginConfig) {
    this.device = device;
    this.pluginConfig = pluginConfig ?? {};
    this.model = modelById(String(device?.product ?? '').split('/').pop());
    this.simulated = String(device?.id ?? '').startsWith(SIM_ID_PREFIX);
    this.enabledKinds = device?.alerts?.enabledKinds ?? [];
    this.charger = null;
    this.docks = null;
    this.refreshTimer = null;
    this.publishTimer = null;
    this.blinkTimer = null;
    this.silent = 0;
    this.host = null;
    this.cid = null;
    this.identifying = false;
    this.draft = {}; // network settings chosen and not yet applied
    this.applying = false;
    this.networkNote = '';
    this.move = null; // what to say when the charger leaves its address as told
    this.refreshing = false;
    this.views = null;
    this.closed = false;
    this.live = false;
    this.counted = false;
  }

  async open() {
    if (!this.model) throw new Error(`Unknown charger model: ${this.device?.product}`);
    try {
      return await this.#open();
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  async #open() {
    const { endpoint, session, lookup } = this.simulated ? await this.#simulatedEndpoint() : await this.#networkEndpoint();
    if (this.closed) throw new Error('closed while opening');
    const charger = new Charger({ endpoint, model: this.model, session, log });
    this.charger = charger;
    this.cid = endpoint.cid;
    charger.on('lost', (err) => this.#fatal(err));
    if (this.model.kind === 'dock') {
      this.docks = new DockMonitor({ lookup, session, onChange: () => this.#schedule(), log });
    }
    await charger.connect();
    if (this.closed) throw new Error('closed while opening');
    this.live = true;
    if (this.host) movedAway.delete(this.host);
    this.onState?.('connection', { connected: true, since: new Date().toISOString() });
    this.#publish();
    charger.on('change', () => this.#schedule());
    this.refreshTimer = setInterval(() => quiet(this.#refresh()), this.#refreshMs());
    this.refreshTimer.unref?.();
    const { unit } = charger.state;
    return {
      channelCount: 1,
      layout: layoutFor(this.model),
      properties: propertyDescriptors(this.model, (id) => charger.has(id)),
      propertyGroups: propertyGroups(this.model),
      identity: { model: unit.model || this.model.name, serial: unit.serial ?? undefined, firmware: unit.firmware ?? null },
    };
  }

  async #simulatedEndpoint() {
    const id = this.device.id.slice(SIM_ID_PREFIX.length);
    await ensureSimulation(simulatedIds(this.pluginConfig));
    const endpoint = simulation?.endpoint(id);
    if (!endpoint) throw new Error('The simulator is switched off in the plugin settings.');
    const sim = simulation;
    return { endpoint, session: sim.sessionOptions, lookup: (cid) => sim.lookupCid(cid) };
  }

  async #networkEndpoint() {
    const host = resolveHost(this.device);
    this.host = host;
    if (this.model.kind === 'dock') {
      ensureBrowser(this.pluginConfig);
      openDevices += 1;
      this.counted = true;
    }
    const endpoint = await findCharger(host, this.pluginConfig);
    if (!endpoint && movedAway.has(host)) throw new Error(movedAway.get(host));
    if (!endpoint) throw new Error(`No charger answered at ${host}. Check that it is on and on this network, and that no firewall is blocking UDP port 8427.`);
    const actual = modelOf(endpoint);
    if (actual && actual !== this.model) throw new Error(`The unit at ${host} is an ${actual.name}, not an ${this.model.name}. Add it again as an ${actual.name}.`);
    return { endpoint, session: {}, lookup: (cid) => browser?.lookupCid(cid, 60_000) ?? null };
  }

  #refreshMs() {
    const ms = Number(this.pluginConfig.refreshIntervalMs);
    return Number.isFinite(ms) && ms > 0 ? Math.min(MAX_REFRESH_MS, Math.max(MIN_REFRESH_MS, ms)) : DEFAULT_REFRESH_MS;
  }

  async #refresh() {
    if (this.refreshing || !this.live) return;
    this.refreshing = true;
    try {
      const answered = await this.charger.refresh();
      this.docks?.refresh();
      this.silent = answered ? 0 : this.silent + 1;
      if (this.silent >= SILENT_REFRESHES) this.#fatal(new Error('the charger stopped answering'));
    } finally {
      this.refreshing = false;
    }
  }

  #fatal(err) {
    if (this.closed || !this.live) return;
    this.live = false;
    this.#blink(false);
    if (this.move && this.host) movedAway.set(this.host, this.move);
    const reason = this.move ? new Error(this.move) : err;
    log('warn', `${this.device.id}: ${reason.message}`);
    this.onFatal?.(reason);
  }

  #schedule() {
    if (this.publishTimer || this.closed || !this.live) return;
    this.publishTimer = setTimeout(() => {
      this.publishTimer = null;
      if (this.live && !this.closed) this.#publish();
    }, PUBLISH_MS);
  }

  /** Reports everything; the shell sends on only what changed. */
  #publish() {
    const { model, charger, docks } = this;
    const { state } = charger;
    const docked = docks ? charger.docked() : [];
    docks?.update(docked);
    const views = bayViews(model, state, docked, (cid) => docks?.info(cid) ?? null);
    const perBay = (of) => Object.fromEntries(views.map((v, i) => [`bay${i + 1}`, of(v, i)]));

    this.onState?.('deviceName', state.unit.name || model.name);
    if (model.kind === 'battery' && state.unit.storageMode != null) this.onState?.('storageMode', state.unit.storageMode);
    this.onState?.('channelName', { channels: { [CARD_CHANNEL]: model.name } });
    const rows = perBay((v, i) => rowOf(model, v, i >= COLUMN_ROWS));
    this.onState?.(ROWS_KEY, { channels: { [CARD_CHANNEL]: rows } });
    this.#blink(Object.values(rows).some((r) => FLASHING.includes(r.dot)));
    this.onState?.(BAYS_KEY, perBay((v) => Object.fromEntries(Object.keys(EMPTY_BAY).map((k) => [k, v[k]]))));
    this.onState?.(UNIT_KEY, this.#unitState());
    this.onState?.(LEGEND_KEY, Object.fromEntries(legendFor(model).map(({ id, text: meaning }) => [id, meaning])));
    if (NETWORK_IDS.every((id) => charger.has(id))) this.onState?.(NETWORK_KEY, this.#networkState());
    this.#warn(views);
  }

  /** Turns the blink over while a dot flashes. It follows the clock, so every charger's dots flash together. */
  #blink(wanted) {
    if (!wanted || !this.live || this.closed) {
      clearTimeout(this.blinkTimer);
      this.blinkTimer = null;
      return;
    }
    if (this.blinkTimer) return;
    const now = Date.now();
    this.onState?.(BLINK_KEY, { channels: { [CARD_CHANNEL]: Math.floor(now / BLINK_MS) % 2 === 0 } });
    this.blinkTimer = setTimeout(() => {
      this.blinkTimer = null;
      this.#blink(true);
    }, BLINK_MS - (now % BLINK_MS) + 5);
    this.blinkTimer.unref?.();
  }

  #warn(views) {
    this.views = views;
    this.onWarnings?.(warningsFor(this.model, this.charger.state, views, this.enabledKinds));
  }

  #unitState() {
    const { model, charger } = this;
    const { unit, slots } = charger.state;
    const out = { identify: this.identifying, temperature: unit.temperature ?? null, serial: unit.serial ?? '', firmware: unit.firmware ?? '' };
    if (model.fanModes) out.fanMode = model.fanModes[unit.fanMode] ?? null;
    if (model.powerMode) out.powerMode = POWER_MODES[unit.powerMode] ?? null;
    if (model.frontPanel) Object.assign(out, { brightness: BRIGHTNESS[unit.brightness] ?? null, invert: unit.invert ?? null });
    if (model.panelLock) out.panelLock = unit.panelLock ?? null;
    if (model.storageLock) out.storageLock = unit.storageLock ?? null;
    slots.forEach((slot, i) => {
      if (model.modules) out[`module${i + 1}`] = moduleName(model, slot);
      if (model.gang) {
        out[`charger${i + 1}`] = slot.type === 0 ? 'Not Connected' : [slot.model, slot.serial].filter(Boolean).join(', ');
        out[`chargerTemperature${i + 1}`] = slot.type === 0 ? null : (slot.temperature ?? null);
      }
    });
    return out;
  }

  /** The network settings: `{ current, saved, wanted, swapped }`, `swapped` null when the charger's address cannot be made out. */
  #network() {
    const { unit } = this.charger.state;
    const swapped = this.simulated ? false : isSwapped(unit, this.host);
    const { current, saved } = networkOf(unit, swapped ?? false);
    return { current, saved, wanted: { ...saved, ...this.draft }, swapped };
  }

  /** What stands in the way of the change, or null. */
  #networkProblem({ current, wanted, swapped }) {
    if (swapped === null) return `The charger reports its address as ${current.address ?? 'unknown'}, but answers at ${this.host}. Its network settings cannot be changed from here.`;
    const problem = problemWith(wanted);
    if (problem || wanted.mode === AUTOMATIC) return problem;
    if (localAddresses().includes(wanted.address)) return 'This computer uses that IP address.';
    const holder = this.simulated ? null : browser?.devices().find((d) => d.ip === wanted.address && !d.cid?.equals(this.cid));
    return holder ? `Another charger (${modelOf(holder)?.name ?? 'unknown'}) uses that IP address.` : null;
  }

  #networkState() {
    const net = this.#network();
    const { current, saved, wanted } = net;
    let status = this.networkNote || 'None';
    if (this.applying) status = 'Applying';
    else if (isChange(wanted, saved)) {
      const far = wanted.mode === MANUAL && !this.simulated && !onLocalSubnet(wanted.address);
      status = this.#networkProblem(net) ?? `Ready to apply.${far ? ' This computer has no address in that subnet, so it may not reach the charger afterwards.' : ''}`;
    }
    return {
      currentIpMode: current.mode, currentIpAddress: current.address, currentSubnetMask: current.subnet, currentGateway: current.gateway,
      ipMode: wanted.mode, ipAddress: wanted.address, subnetMask: wanted.subnet, gateway: wanted.gateway,
      networkStatus: status, applyNetwork: false,
    };
  }

  /** Keeps one value of a change to the network settings. Nothing is sent. */
  #draftNetwork(propertyId, value) {
    const next = String(value ?? '').trim();
    if (propertyId === 'ipMode' ? ![AUTOMATIC, MANUAL].includes(next) : propertyId === 'subnetMask' ? !isSubnetMask(next) : !isIpv4(next)) throw bad(`"${next}" is not valid here.`);
    this.draft[DRAFT_FIELDS[propertyId]] = next;
    this.networkNote = '';
    this.#publish();
  }

  async #applyNetwork(value) {
    if (typeof value !== 'boolean') throw bad('applyNetwork is on or off.');
    if (!value) return;
    if (this.applying) throw new HttpError(409, 'busy', 'A change is being applied.');
    const net = this.#network();
    const { saved, wanted, swapped } = net;
    if (!isChange(wanted, saved)) throw bad('There is no new network setting to apply.');
    const problem = this.#networkProblem(net);
    if (problem) throw bad(problem);
    const stays = wanted.mode === MANUAL && wanted.address === net.current.address;
    this.move = stays ? null : wanted.mode === MANUAL
      ? `The charger was given the address ${wanted.address}. Remove it here, then add it again at that address.`
      : 'The charger was set to get its address automatically. Remove it here, then add it again from the discovered devices.';
    this.applying = true;
    this.#publish();
    let result;
    try {
      result = await this.charger.setNetwork(writesFor(wanted, swapped));
    } finally {
      this.applying = false;
    }
    if (result.silent) {
      this.#fatal(new Error('the charger stopped answering after its network settings changed'));
      return;
    }
    if (!result.ok) {
      this.move = null;
      this.networkNote = result.refused === null ? 'The charger did not take every new setting. Check the current ones.' : 'The charger refused the change.';
      this.draft = {};
      if (this.live) this.#publish();
      throw new HttpError(409, result.refused === null ? 'not_applied' : 'refused', this.networkNote);
    }
    this.draft = {};
    this.networkNote = 'Applied.';
    if (this.live) this.#publish();
  }

  /** The project's alert settings: which of the optional notices to give. */
  setAlertSettings(alerts) {
    this.enabledKinds = alerts?.enabledKinds ?? [];
    if (this.live && this.views) this.#warn(this.views);
  }

  async setProperty({ propertyId, value }) {
    if (!this.live) throw new HttpError(503, 'not_connected', 'The charger is not connected.');
    if (propertyId === 'identify') {
      if (typeof value !== 'boolean') throw bad('identify is on or off.');
      const { ok } = await this.charger.identify(value);
      if (!ok) throw new HttpError(409, 'refused', 'The charger refused to identify itself.');
      this.identifying = value;
      if (this.live) this.#publish();
      return;
    }
    if (propertyId in DRAFT_FIELDS || propertyId === 'applyNetwork') {
      if (!NETWORK_IDS.every((id) => this.charger.has(id))) throw new HttpError(404, 'unknown_property', 'This charger has no network settings.');
      return propertyId === 'applyNetwork' ? this.#applyNetwork(value) : this.#draftNetwork(propertyId, value);
    }
    const wanted = settingValue(this.model, propertyId, value);
    if (!this.charger.has(SETTINGS[wanted.setting].id)) throw new HttpError(404, 'unknown_property', `${propertyId} is not a setting of this charger`);
    const { ok, refused } = await this.charger.set(wanted.setting, wanted.value);
    // what the charger holds now, whatever was asked for
    if (this.live) this.#publish();
    if (!ok) throw new HttpError(409, refused === null ? 'not_applied' : 'refused', 'The charger did not take the change.');
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.live = false;
    clearInterval(this.refreshTimer);
    clearTimeout(this.blinkTimer);
    clearTimeout(this.publishTimer);
    if (this.counted) openDevices -= 1;
    await Promise.allSettled([this.docks?.close(), this.charger?.close()]);
    await delay(0);
  }
}

export const createMonitoringAdapter = (device, pluginConfig) => new ChargerAdapter(device, pluginConfig);
