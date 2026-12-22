// A fake Shure ACN unit on loopback: the same SDT and DMP wire as a charger, in
// either dialect, over a plain store of properties. It exists so the whole
// stack runs with nothing attached, and so failures can be staged.

import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { authTag, sessionKey } from '../acn/crypto.js';
import {
  DMP, DmpDecoder, MGMT, PROTO_DMP, PROTO_DMP_PLAIN, PROTO_SDT, SDT_VEC, TRAILER_FIRST_RELIABLE, TRAILER_PLAIN,
  buildJoin, buildJoinAccept, buildWrapper, clientBlock, dmpProps, encryptDmp, mgmtAck, mgmtAssociate, mgmtDeclare,
  parseJoin, parseJoinAccept, parseMgmt, parseWrapper, propPdu, rootParse, sdtLeaving, rootWrap, sdtPdus,
} from '../acn/pdu.js';
import { SHURE_CID_TAIL, buildDeviceAdvert, isSrvRqst, parseSlpReply } from '../acn/slp.js';

const noop = () => {};
const HOST = '127.0.0.1';
const newer = (a, b) => ((a - b) >>> 0) - 1 < 0x7fffffff;
/** A made-up component ID. */
export const fakeCid = (n) => Buffer.from(`${(0xaa000000 + n).toString(16)}${SHURE_CID_TAIL}`, 'hex');

export class FakeUnit extends EventEmitter {
  /**
   * @param {object} options
   * @param {Map<number|string, Buffer>} options.store what it holds
   * @param {Set<number|string>} [options.writable] what a SET may change
   * @param {Set<number|string>} [options.writeOnly] accepted, never read back
   */
  constructor({ cid, fctn, dcid = '00000000-0000-0000-0000-000000000000', encrypted = false, store = new Map(), writable = new Set(), writeOnly = new Set() }) {
    super();
    Object.assign(this, { cid, fctn, dcid, encrypted, store, writable, writeOnly });
    this.proto = encrypted ? PROTO_DMP : PROTO_DMP_PLAIN;
    this.sessions = new Map();
    this.sock = null;
    this.port = 0;
    // test knobs
    this.silent = false;
    this.rejectWrites = false; // SETs are ignored
    this.pushes = true; // EVENTs to subscribers
    this.drop = null; // (datagram) => true to lose it
    this.counters = { joins: 0, gets: 0, sets: 0, stale: 0, uncommitted: 0 };
  }

  async listen() {
    this.sock = dgram.createSocket('udp4');
    this.sock.on('error', noop);
    this.sock.on('message', (msg, rinfo) => this.#onDatagram(msg, rinfo));
    await new Promise((resolve, reject) => {
      this.sock.once('error', reject);
      this.sock.bind(0, HOST, resolve);
    });
    this.port = this.sock.address().port;
    return this;
  }

  async stop() {
    const { sock } = this;
    this.sock = null;
    this.sessions.clear();
    if (sock) await new Promise((resolve) => sock.close(resolve));
  }

  get advert() {
    return buildDeviceAdvert({ cid: this.cid, dcid: this.dcid, fctn: this.fctn, uacn: this.fctn, ip: HOST, port: this.port, encrypted: this.encrypted });
  }

  /** What discovery makes of this unit. */
  get endpoint() {
    return parseSlpReply(this.advert);
  }

  /** Changes a property as the unit itself would, and tells whoever subscribed. */
  setLocal(id, value) {
    this.store.set(id, Buffer.from(value));
    if (!this.pushes) return;
    for (const s of this.sessions.values()) if (s.subs.has(id)) this.#dmp(s, propPdu(DMP.EVENT, id, value));
  }

  /** Ends every session, as a restart does. */
  leave() {
    for (const s of this.sessions.values()) this.#send(s, rootWrap(this.cid, sdtLeaving()));
    this.sessions.clear();
  }

  #onDatagram(msg, rinfo) {
    if (this.silent || this.drop?.(msg)) return;
    if (isSrvRqst(msg)) {
      this.sock?.send(this.advert, rinfo.port, rinfo.address, noop);
      return;
    }
    const root = rootParse(msg);
    if (!root) return;
    const peer = root.cid.toString('hex');
    for (const { vector, data } of sdtPdus(root.sdt)) {
      if (vector === SDT_VEC.JOIN) this.#onJoin(root.cid, data, rinfo);
      else if (vector === SDT_VEC.JOIN_ACCEPT) this.#onAccept(peer, data);
      else if (vector === SDT_VEC.REL_WRAP || vector === SDT_VEC.UNREL_WRAP) this.#onWrapper(peer, vector === SDT_VEC.REL_WRAP, data);
      else if (vector === SDT_VEC.LEAVING || vector === SDT_VEC.NAK) this.sessions.delete(peer);
    }
  }

  #onJoin(peerCid, data, rinfo) {
    const join = parseJoin(data);
    // a JOIN for a component ID the unit does not own gets no reply of any kind
    if (!join?.memberCid.equals(this.cid)) return;
    this.counters.joins += 1;
    const chan = 0x1000 | (randomBytes(1)[0] << 4);
    const key = this.encrypted ? sessionKey(peerCid, this.cid, join.chan, chan) : null;
    const s = {
      peerCid: Buffer.from(peerCid), peerChan: join.chan, peerRel: join.relSeq, peerTotal: null, address: rinfo.address, port: rinfo.port,
      chan, total: chan + 1, rel: chan, firstRel: null, key, nonce: randomBytes(8), pos: 0, decoder: key && new DmpDecoder(key), subs: new Set(),
    };
    this.sessions.set(peerCid.toString('hex'), s);
    this.#send(s, buildJoinAccept(this.cid, peerCid, join.chan, join.relSeq, chan));
    this.#send(s, buildJoin(this.cid, peerCid, chan));
  }

  #onAccept(peer, data) {
    const s = this.sessions.get(peer);
    if (s && parseJoinAccept(data) && this.encrypted) this.#reliable(s, [clientBlock(1, PROTO_SDT, s.peerChan, mgmtDeclare(this.proto))]);
  }

  #onWrapper(peer, reliable, data) {
    const s = this.sessions.get(peer);
    const w = parseWrapper(data);
    if (!s || !w) return;
    // the counters are 32-bit and only go up; anything from the past is dropped
    if ((s.peerTotal !== null && !newer(w.total, s.peerTotal)) || (reliable && !newer(w.rel, s.peerRel))) {
      this.counters.stale += 1;
      return;
    }
    s.peerTotal = w.total;
    if (reliable) {
      s.peerRel = w.rel;
      this.#unreliable(s, [clientBlock(1, PROTO_SDT, s.peerChan, mgmtAck(s.peerRel))]);
    }
    for (const { proto, payload } of w.blocks) {
      if (proto === PROTO_SDT) {
        const mgmt = parseMgmt(payload);
        if (mgmt?.vec === MGMT.DECLARE && mgmt.proto === this.proto) this.#reliable(s, [clientBlock(1, PROTO_SDT, s.peerChan, mgmtAssociate(this.proto))]);
      } else if (proto === this.proto) {
        const dmp = s.decoder ? s.decoder.decode(payload) : payload;
        if (dmp) this.#onDmp(s, dmpProps(dmp));
      }
    }
  }

  #onDmp(s, props) {
    const committed = props.some((p) => p.id === null);
    for (const { vector, id, value } of props) {
      if (id === null) continue;
      if (vector === DMP.GET) {
        this.counters.gets += 1;
        const held = this.store.get(id);
        this.#dmp(s, held && !this.writeOnly.has(id) ? propPdu(DMP.GET_REPLY, id, held) : propPdu(DMP.GET_FAIL, id, Buffer.from([held ? 3 : 2])));
      } else if (vector === DMP.SUBSCRIBE) {
        if (this.store.has(id)) s.subs.add(id);
        this.#dmp(s, this.store.has(id) ? propPdu(DMP.SUB_ACCEPT, id) : propPdu(DMP.SUB_REJECT, id, Buffer.from([10])));
      } else if (vector === DMP.SET) {
        this.counters.sets += 1;
        if (!this.encrypted && !committed) {
          this.counters.uncommitted += 1;
          continue;
        }
        if (this.rejectWrites) continue;
        this.emit('set', { id, value });
        if (this.writeOnly.has(id)) this.store.set(id, value);
        else if (this.writable.has(id) && this.store.has(id)) this.setLocal(id, value);
        else this.#dmp(s, propPdu(DMP.SET_FAIL, id, Buffer.from([this.store.has(id) ? 4 : 2])));
      }
    }
  }

  #send(s, packet) {
    this.sock?.send(packet, s.port, s.address, noop);
  }

  #reliable(s, blocks) {
    const total = s.total;
    s.total = (s.total + 1) >>> 0;
    s.rel = (s.rel + 1) >>> 0;
    const trailer = s.firstRel === null ? TRAILER_FIRST_RELIABLE : TRAILER_PLAIN;
    s.firstRel ??= s.rel;
    this.#send(s, buildWrapper(this.cid, s.chan, total, s.rel, s.firstRel, blocks, true, trailer));
  }

  #unreliable(s, blocks) {
    const total = s.total;
    s.total = (s.total + 1) >>> 0;
    this.#send(s, buildWrapper(this.cid, s.chan, total, s.rel, s.rel, blocks, false, TRAILER_PLAIN));
  }

  #dmp(s, pdu) {
    let payload = pdu;
    if (s.key) {
      const block = encryptDmp(s.key, s.nonce, s.pos, pdu);
      s.pos += pdu.length;
      payload = Buffer.concat([block, authTag(s.key, block)]);
    }
    this.#reliable(s, [clientBlock(1, this.proto, s.peerChan, payload)]);
  }
}
