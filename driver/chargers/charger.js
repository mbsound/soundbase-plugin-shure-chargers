// One charger on the network: a session, the state it reports, and its settings.
// `state` is `{ unit: {...}, slots: [{...}], bays: [{...}] }`, holding decoded
// values under the field names of `propertiesFor`. `change` is emitted when any
// of it changes, `lost` once when the session ends without being asked to.

import { EventEmitter } from 'node:events';
import { AcnSession } from '../acn/session.js';
import { DMP } from '../acn/pdu.js';
import { ADDR, KEY, SETTINGS, propertiesFor } from './properties.js';

const same = (a, b) => (Array.isArray(a) && Array.isArray(b) ? a.length === b.length && a.every((x, i) => x === b[i]) : a === b);

export class Charger extends EventEmitter {
  constructor({ endpoint, model, session = {}, log = () => {} }) {
    super();
    this.model = model;
    this.log = log;
    this.props = new Map(propertiesFor(model).map((p) => [p.id, p]));
    this.absent = new Set(); // properties the unit says it does not have
    this.state = {
      unit: {},
      slots: Array.from({ length: model.slots }, () => ({})),
      bays: Array.from({ length: model.bays }, () => ({})),
    };
    this.closing = false;
    this.session = new AcnSession({ host: endpoint.ip, port: endpoint.port, deviceCid: endpoint.cid, encrypted: endpoint.encrypted, log, ...session });
    this.session.on('dmp', (p) => {
      if (p.vector === DMP.EVENT || p.vector === DMP.GET_REPLY) this.#apply(p.id, p.value);
    });
    let lost = false;
    const onLost = (why) => {
      if (this.closing || lost) return;
      lost = true;
      this.emit('lost', new Error(why));
    };
    this.session.on('error', (err) => onLost(err.message));
    this.session.on('leaving', () => onLost('the charger ended the session'));
  }

  async connect() {
    await this.session.open();
    const answered = await this.refresh();
    if (!answered) throw new Error('the charger opened a session but answered no reads');
    this.session.subscribe([...this.props.keys()].filter((id) => !this.absent.has(id)));
  }

  /** Reads everything again. Returns how many properties answered. */
  async refresh() {
    const ids = [...this.props.keys()].filter((id) => !this.absent.has(id));
    const { replies } = await this.session.getMany(ids);
    for (const reply of replies.values()) if (reply.vector === DMP.GET_FAIL) this.absent.add(reply.id);
    return replies.size;
  }

  has(id) {
    return this.props.has(id) && !this.absent.has(id);
  }

  #apply(id, value) {
    const prop = this.props.get(id);
    if (!prop) return;
    const decoded = prop.decode(value);
    const holder = prop.scope === 'unit' ? this.state.unit : this.state[`${prop.scope}s`][prop.index];
    if (same(holder[prop.field], decoded)) return;
    holder[prop.field] = decoded;
    this.emit('change');
  }

  /** The component ID docked in each bay (null when empty), for a docking charger. */
  docked() {
    if (this.model.docked === 'list') return this.state.unit.dockedList ?? Array(this.model.bays).fill(null);
    return this.state.bays.map((b) => (b.present === false ? null : (b.cid ?? null)));
  }

  /** Writes a setting and reads it back: `{ ok, refused }`. */
  async set(setting, value) {
    const { id, encode } = SETTINGS[setting];
    const { ok, refused } = await this.session.set(id, encode(value));
    return { ok, refused };
  }

  /** Writes the network settings together: `{ ok, refused, silent }`. */
  setNetwork(writes) {
    return this.session.setTogether(writes);
  }

  /** Flashes the charger so it can be found, or stops it. */
  async identify(on) {
    const byKey = async () => this.session.write(KEY.FLASH, Buffer.from([on ? 1 : 0]));
    const byAddress = async () => this.session.write(on ? ADDR.FLASH : ADDR.STOP_FLASH, Buffer.from([1]));
    let refused = await (this.model.identify === 'flash' ? byAddress() : byKey());
    if (refused !== null && this.model.identify === 'either') refused = await byAddress();
    return { ok: refused === null, refused };
  }

  async close() {
    this.closing = true;
    await this.session.close();
  }
}
