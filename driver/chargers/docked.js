// The transmitters docked in a charger's bays. A docking charger says which
// device is in each bay; the battery is the device's own to report, so each one
// gets a session of its own for as long as it sits there.

import { AcnSession } from '../acn/session.js';
import { DMP } from '../acn/pdu.js';
import { DOCKED } from './models.js';
import { DOCKED_PROPS } from './properties.js';

const RETRY_MS = 15_000;

export class DockMonitor {
  /**
   * @param {object} options
   * @param {(cidHex: string) => object|null} options.lookup where a device answers, from discovery
   * @param {() => void} options.onChange called when anything reported changes
   */
  constructor({ lookup, onChange, session = {}, retryMs = RETRY_MS, log = () => {} }) {
    this.lookup = lookup;
    this.onChange = onChange;
    this.options = session;
    this.retryMs = retryMs;
    this.log = log;
    this.units = new Map(); // cid hex -> { cid, model, info, session, props, retryAt }
    this.closed = false;
  }

  /** What is known about a docked device: `{ model, reachable, name, charge, … }`, or null. */
  info(cidHex) {
    const unit = cidHex ? this.units.get(cidHex) : null;
    return unit ? { model: unit.model, reachable: Boolean(unit.session?.ready), ...unit.info } : null;
  }

  /** Follow exactly these devices: sessions open for the new ones and close for the ones taken out. */
  update(cids) {
    if (this.closed) return;
    const wanted = new Set(cids.filter(Boolean));
    for (const [cid, unit] of this.units) {
      if (wanted.has(cid)) continue;
      this.units.delete(cid);
      unit.session?.close().catch(() => {});
    }
    for (const cid of wanted) {
      if (this.units.has(cid)) continue;
      const unit = { cid, model: null, info: {}, session: null, props: null, retryAt: 0 };
      this.units.set(cid, unit);
      this.#follow(unit);
    }
  }

  /** Reads every docked device again, and tries the ones with no session. */
  refresh() {
    for (const unit of this.units.values()) {
      if (unit.session) {
        if (unit.session.ready) this.#read(unit).catch((err) => this.log('debug', `docked ${unit.model}: ${err.message}`));
      } else if (Date.now() >= unit.retryAt) {
        this.#follow(unit);
      }
    }
  }

  #follow(unit) {
    this.#open(unit).catch((err) => this.log('debug', `docked ${unit.model ?? 'device'}: ${err.message}`));
  }

  async #open(unit) {
    const endpoint = this.lookup(unit.cid);
    const type = DOCKED[endpoint?.fctn];
    if (!type || !endpoint.cid) return;
    if (unit.model !== type.model) {
      unit.model = type.model;
      this.onChange();
    }
    unit.props = DOCKED_PROPS[type.kind];
    const session = new AcnSession({ host: endpoint.ip, port: endpoint.port, deviceCid: endpoint.cid, encrypted: endpoint.encrypted, log: this.log, ...this.options });
    unit.session = session;
    const drop = () => {
      if (unit.session !== session) return;
      unit.session = null;
      unit.info = {};
      unit.retryAt = Date.now() + this.retryMs;
      if (this.units.get(unit.cid) === unit) this.onChange();
      session.close().catch(() => {});
    };
    session.on('error', drop);
    session.on('leaving', drop);
    session.on('dmp', ({ vector, id, value }) => {
      if (vector !== DMP.EVENT && vector !== DMP.GET_REPLY) return;
      const prop = unit.props.find((p) => p.id === id);
      if (!prop) return;
      const decoded = prop.decode(value);
      if (unit.info[prop.field] === decoded) return;
      unit.info[prop.field] = decoded;
      this.onChange();
    });
    try {
      await session.open();
      await this.#read(unit);
      session.subscribe(unit.props.map((p) => p.id));
      this.onChange();
    } catch (err) {
      drop();
      throw err;
    }
  }

  #read(unit) {
    return unit.session.getMany(unit.props.map((p) => p.id));
  }

  async close() {
    this.closed = true;
    const sessions = [...this.units.values()].map((u) => u.session).filter(Boolean);
    this.units.clear();
    await Promise.allSettled(sessions.map((s) => s.close()));
  }
}
