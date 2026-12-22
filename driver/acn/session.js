// One ACN SDT session with a device, held open for as long as the caller wants it.
//
// The units come in two dialects, and a unit's SLP advert says which it speaks:
//
//   encrypted  DMP protocol 0x102. Both ends declare it, we associate with the
//              device's channel, and every DMP block is encrypted and signed
//              under a key derived from the join.
//   clear      DMP protocol 2. We declare, the device associates, blocks are
//              in the clear, every SET is followed by a commit PDU, and sends
//              are paced: the unit has a small receive buffer.
//
//   SLP advert x3 -> 3 s gap -> JOIN -> JOIN_ACCEPT / reciprocal JOIN ->
//   declare / associate -> ready.
//
// The session keeps itself alive: a cumulative ack of the device's reliable
// frontier every 1.4 s and an SLP re-registration every 4 s.
//
// The reliable-sequence lockstep matters: JOIN advertises the reliable base as
// our channel number, so the device expects our first reliable wrapper at
// chan+1. The counters are 32-bit and run on past 0xffff; one that wraps there
// looks like a packet from the distant past and the device stops answering.

import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { authTag, sessionKey } from './crypto.js';
import {
  COMMIT_PDU,
  DMP,
  DmpDecoder,
  JOIN_REFUSE_REASON,
  MGMT,
  PROTO_DMP,
  PROTO_DMP_PLAIN,
  PROTO_SDT,
  SDT_VEC,
  TRAILER_ACK_REQUEST,
  TRAILER_FIRST_RELIABLE,
  TRAILER_PLAIN,
  buildJoin,
  buildJoinAccept,
  buildWrapper,
  clientBlock,
  dmpProps,
  encryptDmp,
  mgmtAck,
  mgmtAssociate,
  mgmtDeclare,
  mgmtDisassociate,
  parseJoin,
  parseJoinAccept,
  parseMgmt,
  parseWrapper,
  propBatch,
  propPdu,
  rootLeave,
  rootParse,
  sdtLeaving,
  sdtPdus,
} from './pdu.js';
import { SLP_GROUP, SLP_PORT, SHURE_CID_TAIL, buildAdvert } from './slp.js';
import { delay, localIpToward, routeLocalIp } from '../netutil.js';

export const TERMINAL_DMP_VECTORS = new Set([DMP.GET_REPLY, DMP.GET_FAIL, DMP.SET_FAIL]);
const GET_ANSWERS = new Set([DMP.GET_REPLY, DMP.GET_FAIL]);

/** A fresh controller CID in Shure's MAC-derived shape. */
export const generateCid = () => Buffer.concat([randomBytes(4), Buffer.from(SHURE_CID_TAIL, 'hex')]);

const noop = () => {};
// properties per GET or SUBSCRIBE in the clear dialect
const CLEAR_BATCH = 8;

export class AcnSession extends EventEmitter {
  /**
   * @param {object} options
   * @param {string} options.host the device's IP address
   * @param {number} options.port the device's control port (from SLP)
   * @param {Buffer} options.deviceCid the device's CID (from SLP); mandatory
   * @param {boolean} [options.encrypted=true] the dialect, from the unit's advert
   * @param {string} [options.localIp] our address facing the device
   * @param {number} [options.slpPort=8427]
   * @param {boolean} [options.multicast=true] advertise on the SLP group
   * @param {boolean} [options.unicastSlp=false] also advertise straight to the device (test fakes)
   * @param {number} [options.advertPulses=3]
   * @param {number} [options.advertGapMs=120]
   * @param {number} [options.joinDelayMs=3000] the advert -> JOIN gap
   * @param {number} [options.connectTimeoutMs=20000]
   * @param {number} [options.writeGateMs] settle time before the first DMP: 800 encrypted, none in the clear
   * @param {number} [options.sendGapMs=25] between sends, clear dialect
   * @param {number} [options.maxInFlight=3] unacknowledged sends allowed, clear dialect
   * @param {number} [options.requestTimeoutMs=3000]
   * @param {number} [options.deadMs=10000] requests pending this long with nothing at all heard from the device end the session
   * @param {(level: string, msg: string) => void} [options.log]
   */
  constructor(options) {
    super();
    const {
      host, port, deviceCid, localIp, slpPort = SLP_PORT, multicast = true, unicastSlp = false,
      advertPulses = 3, advertGapMs = 120, joinDelayMs = 3000, connectTimeoutMs = 20000,
      encrypted = true, sendGapMs = 25, maxInFlight = 3,
      writeGateMs = encrypted ? 800 : 0, requestTimeoutMs = 3000, deadMs = 10000, log = noop,
    } = options;
    if (!host || !port) throw new Error('AcnSession needs host and port');
    if (!deviceCid || deviceCid.length !== 16) throw new Error('AcnSession needs the 16-byte device CID');
    this.host = host;
    this.encrypted = encrypted;
    this.dmpProto = encrypted ? PROTO_DMP : PROTO_DMP_PLAIN;
    this.sendGapMs = sendGapMs;
    this.maxInFlight = maxInFlight;
    this.queue = []; // clear dialect: payloads waiting for their turn
    this.pumping = false;
    this.lastSentAt = 0;
    this.port = port;
    this.deviceCid = Buffer.from(deviceCid);
    // a guess from the interface table until open() asks the routing table
    this.localIpGiven = Boolean(localIp);
    this.localIp = localIp ?? localIpToward(host);
    this.slpPort = slpPort;
    this.multicast = multicast;
    this.unicastSlp = unicastSlp;
    this.advertPulses = advertPulses;
    this.advertGapMs = advertGapMs;
    this.joinDelayMs = joinDelayMs;
    this.connectTimeoutMs = connectTimeoutMs;
    this.writeGateMs = writeGateMs;
    this.requestTimeoutMs = requestTimeoutMs;
    this.deadMs = deadMs;
    this.log = log;

    this.cid = generateCid();
    // a high random channel each session (`channel` fixes it, for tests)
    this.ourChan = Number.isInteger(options.channel) ? options.channel & 0xffff : 0x8000 | (randomBytes(1)[0] << 4);
    this.devChan = null;

    // SDT transport counters, 32-bit (reliable base == chan)
    this.totalSeq = this.ourChan + 1;
    this.relSeq = this.ourChan;
    this.firstRelSeq = null;
    this.firstRel = true;
    this.unacked = new Map(); // our rel seq -> blocks, for NAK retransmit
    this.devRel = 0; // the device's reliable frontier we cumulatively ack

    // crypto
    this.key = null;
    this.txNonce = randomBytes(8);
    this.txPos = 0;
    this.decoder = null;

    // state machine
    this.acceptedUs = false;
    this.sentAccept = false;
    this.joined = false;
    this.protoOk = false;
    this.recipAssocSent = false;
    this.ready = false;
    this.closed = false;
    this.refused = null;

    this.sock = null;
    this.slpSock = null;
    this.advert = null;
    this.lastSlp = 0;
    this.lastKeepalive = 0;
    this.keepaliveTimer = null;
    // when the oldest request since the device was last heard went out; null while it is answering
    this.awaitingSince = null;

    this.waiters = new Map(); // property -> Set<{ accepts: Set<vector>, resolve }>
    this.stats = { sent: 0, received: 0, decoded: 0, undecodable: 0, naks: 0 };
  }

  // -- lifecycle ----------------------------------------------------------------

  /** Runs the prologue and resolves once DMP may be sent. */
  async open() {
    if (this.sock) throw new Error('session already opened');
    // The advert names our address and the unit talks back to it, so it has to be the address
    // the JOIN will really leave from: the routing table's answer, not the first adapter's.
    if (!this.localIpGiven) this.localIp = (await routeLocalIp(this.host)) ?? this.localIp;
    if (this.closed) throw new Error('session closed before it opened');
    this.sock = await this.bind(0);
    this.sock.on('message', (msg, rinfo) => {
      if (rinfo.address === this.host) this.onDatagram(msg);
    });
    this.sock.on('error', (err) => this.fail(err));
    const { port: srcPort } = this.sock.address();
    this.advert = buildAdvert({ cid: this.cid, ip: this.localIp, port: srcPort });
    this.log('debug', `session ${this.cid.toString('hex')} chan 0x${this.ourChan.toString(16)} from ${this.localIp}:${srcPort} to ${this.host}:${this.port}`);

    await this.advertise();
    if (this.closed) throw new Error('session closed during advertisement');
    this.sock.send(buildJoin(this.cid, this.deviceCid, this.ourChan), this.port, this.host);
    this.log('debug', `JOIN sent (chan 0x${this.ourChan.toString(16)})`);

    const deadline = Date.now() + this.connectTimeoutMs;
    while (!this.protoOk && !this.closed && !this.refused && Date.now() < deadline) {
      await delay(20);
    }
    if (this.refused) {
      const why = JOIN_REFUSE_REASON[this.refused] ?? this.refused;
      await this.teardown();
      throw new Error(`${this.host} refused the session (JOIN_REFUSE ${why})`);
    }
    if (!this.protoOk) {
      await this.teardown();
      throw new Error(
        `Could not associate with ${this.host}:${this.port}. The device never answered the ` +
          'session request. Check that it is on, and that no firewall is blocking UDP.'
      );
    }
    // the device drops writes issued into a half-open association; settle once here
    await delay(this.writeGateMs);
    if (this.closed) throw new Error('session closed during association');
    this.ready = true;
    this.keepaliveTimer = setInterval(() => this.keepalive(), 200);
    this.keepaliveTimer.unref?.();
    this.emit('ready');
    return this;
  }

  bind(port) {
    return new Promise((resolve, reject) => {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      sock.once('error', reject);
      sock.bind(port, () => {
        sock.removeListener('error', reject);
        resolve(sock);
      });
    });
  }

  async advertise() {
    try {
      this.slpSock = await this.bind(this.slpPort);
    } catch (err) {
      this.log('debug', `could not bind SLP :${this.slpPort} (${err.message}); advertising from an ephemeral port`);
      this.slpSock = await this.bind(0);
    }
    if (this.closed) {
      // closed while the bind was in flight: teardown has run and will not see this socket
      this.slpSock.close();
      this.slpSock = null;
      return;
    }
    this.slpSock.on('error', noop);
    this.slpSock.on('message', noop);
    try {
      this.slpSock.setMulticastTTL(4);
      if (this.multicast) {
        this.slpSock.setMulticastInterface(this.localIp);
        this.slpSock.addMembership(SLP_GROUP, this.localIp);
      }
    } catch (err) {
      this.log('debug', `SLP multicast setup: ${err.message}`);
    }
    for (let i = 0; i < this.advertPulses; i += 1) {
      this.sendAdvert();
      await delay(this.advertGapMs);
    }
    this.log('debug', `SLP advert sent; waiting ${this.joinDelayMs} ms before JOIN`);
    await delay(this.joinDelayMs);
  }

  sendAdvert() {
    if (!this.slpSock || !this.advert) return;
    if (this.multicast) this.slpSock.send(this.advert, this.slpPort, SLP_GROUP, noop);
    if (this.unicastSlp) this.slpSock.send(this.advert, this.slpPort, this.host, noop);
    this.lastSlp = Date.now();
  }

  keepalive() {
    if (this.closed) return;
    const now = Date.now();
    if (this.ready && this.awaitingSince !== null && now - this.awaitingSince > this.deadMs) {
      // requests are going out and not one datagram has come back: the unit is gone (power, cable,
      // a reboot). Waiting for every read to time out in turn takes minutes; say so now.
      this.fail(new Error(`nothing heard from ${this.host} for ${Math.round((now - this.awaitingSince) / 1000)} s`));
      return;
    }
    if (now - this.lastSlp > 4000) this.sendAdvert();
    if (this.joined && now - this.lastKeepalive > 1400) {
      this.ackDevice();
      this.lastKeepalive = now;
    }
  }

  /** Clean disconnect: disassociate, LEAVING, root-layer leave. Idempotent. */
  async close() {
    await this.teardown();
  }

  async teardown() {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    this.keepaliveTimer = null;
    for (const waiters of this.waiters.values()) for (const w of waiters) w.resolve(null);
    this.waiters.clear();
    if (this.sock && this.joined && this.devChan) {
      try {
        for (let i = 0; i < 2; i += 1) {
          this.sendReliable([clientBlock(1, PROTO_SDT, 0, mgmtDisassociate())]);
          this.sendReliable([clientBlock(1, PROTO_SDT, 0, sdtLeaving())]);
          await delay(50);
        }
        const leave = rootLeave(this.cid, this.deviceCid);
        this.sock.send(leave, this.port, this.host, noop);
        this.sock.send(leave, this.port, this.host, noop);
        await delay(20);
      } catch (err) {
        this.log('debug', `disconnect: ${err.message}`);
      }
    }
    for (const s of [this.sock, this.slpSock]) {
      try {
        s?.close();
      } catch {
        // already closed
      }
    }
    this.sock = null;
    this.slpSock = null;
    this.emit('close');
  }

  fail(err) {
    if (this.closed) return;
    this.log('error', `session error: ${err?.message || err}`);
    this.emit('error', err);
    this.teardown().catch(noop);
  }

  // -- SDT senders -----------------------------------------------------------------

  sendReliable(blocks) {
    const tot = this.totalSeq;
    this.totalSeq = (this.totalSeq + 1) >>> 0;
    this.relSeq = (this.relSeq + 1) >>> 0;
    if (this.firstRelSeq === null) this.firstRelSeq = this.relSeq;
    const trailer = this.firstRel ? TRAILER_FIRST_RELIABLE : TRAILER_PLAIN;
    this.firstRel = false;
    this.unacked.set(this.relSeq, blocks);
    // oldest-available is pinned at the first reliable seq
    const pkt = buildWrapper(this.cid, this.ourChan, tot, this.relSeq, this.firstRelSeq, blocks, true, trailer);
    this.sock?.send(pkt, this.port, this.host, noop);
    this.stats.sent += 1;
  }

  sendUnreliable(blocks, trailer = TRAILER_PLAIN) {
    const tot = this.totalSeq;
    this.totalSeq = (this.totalSeq + 1) >>> 0;
    const pkt = buildWrapper(this.cid, this.ourChan, tot, this.relSeq, this.relSeq, blocks, false, trailer);
    this.sock?.send(pkt, this.port, this.host, noop);
  }

  /** Cumulative unreliable ack of the device's reliable frontier. */
  ackDevice() {
    // in the clear dialect the unit acknowledges our sends only when asked to
    const trailer = !this.encrypted && this.unacked.size > 0 ? TRAILER_ACK_REQUEST : TRAILER_PLAIN;
    this.sendUnreliable([clientBlock(1, PROTO_SDT, this.devChan ?? 0, mgmtAck(this.devRel))], trailer);
  }

  /** Sends one DMP payload in the session's dialect. */
  sendDmp(pdu) {
    if (!this.encrypted) {
      this.queue.push(pdu);
      this.pump().catch((err) => this.fail(err));
      return;
    }
    if (!this.key) throw new Error('session has no key yet');
    const cb = encryptDmp(this.key, this.txNonce, this.txPos, pdu);
    this.txPos += pdu.length;
    const block = Buffer.concat([cb, authTag(this.key, cb)]);
    this.sendReliable([clientBlock(1, PROTO_DMP, 0, block)]);
  }

  /** Clear dialect: one send at a time, `sendGapMs` apart, at most `maxInFlight` unacknowledged. */
  async pump() {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.queue.length && !this.closed) {
        const wait = this.lastSentAt + this.sendGapMs - Date.now();
        if (wait > 0 || this.unacked.size >= this.maxInFlight) {
          await delay(Math.max(wait, 5));
          continue;
        }
        this.sendReliable([clientBlock(1, PROTO_DMP_PLAIN, 0, this.queue.shift())]);
        this.lastSentAt = Date.now();
      }
    } finally {
      this.pumping = false;
      if (this.closed) this.queue.length = 0;
    }
  }

  // -- receive -------------------------------------------------------------------------

  onDatagram(data) {
    if (this.closed) return;
    this.stats.received += 1;
    this.awaitingSince = null;
    const root = rootParse(data);
    if (!root) return;
    // the device coalesces its cumulative ack and its reliable DECL09 into
    // one datagram; every SDT PDU in it has to be seen
    for (const { vector, data: vdata } of sdtPdus(root.sdt)) this.dispatch(vector, vdata);
    if (this.acceptedUs && this.sentAccept && this.devChan && !this.joined) this.completeJoin();
  }

  dispatch(vec, vdata) {
    switch (vec) {
      case SDT_VEC.JOIN_ACCEPT: {
        const accept = parseJoinAccept(vdata);
        if (!accept) return;
        this.acceptedUs = true;
        this.devChan = accept.recipChan;
        this.log('debug', `JOIN_ACCEPT: device chan 0x${this.devChan.toString(16)}`);
        return;
      }
      case SDT_VEC.JOIN: {
        const join = parseJoin(vdata);
        if (!join) return;
        this.devChan = join.chan;
        this.devRel = join.relSeq;
        if (!this.sentAccept) {
          this.sock?.send(
            buildJoinAccept(this.cid, this.deviceCid, this.devChan, join.relSeq, this.ourChan),
            this.port, this.host, noop
          );
          this.sentAccept = true;
          this.log('debug', `reciprocal JOIN: device chan 0x${this.devChan.toString(16)}, accepted`);
        }
        return;
      }
      case SDT_VEC.REL_WRAP:
      case SDT_VEC.UNREL_WRAP: {
        const w = parseWrapper(vdata);
        if (!w) return;
        if (vec === SDT_VEC.REL_WRAP) {
          this.devRel = w.rel >>> 0;
          this.scanAssoc(w.blocks);
          // reactive cumulative ack on every device reliable wrapper keeps
          // the device's send window drained
          this.ackDevice();
          this.lastKeepalive = Date.now();
        } else {
          this.scanAssoc(w.blocks);
        }
        for (const { proto, payload } of w.blocks) {
          if (proto === PROTO_DMP_PLAIN && !this.encrypted) {
            this.handleDmp(payload);
          } else if (proto === PROTO_DMP && this.decoder && payload[0] === 0x01) {
            const dec = this.decoder.decode(payload);
            if (dec) {
              this.stats.decoded += 1;
              this.handleDmp(dec);
            } else {
              this.stats.undecodable += 1;
            }
          }
        }
        return;
      }
      case SDT_VEC.NAK: {
        this.stats.naks += 1;
        const missed = vdata.length >= 24 ? vdata.readUInt32BE(20) : null;
        this.log('debug', `NAK missed=0x${(missed ?? 0).toString(16)}`);
        if (missed === null) return;
        const seqs = [...this.unacked.keys()]
          .filter((q) => ((q - missed) >>> 0) < 0x80000000)
          .sort((a, b) => ((a - missed) >>> 0) - ((b - missed) >>> 0));
        for (const sq of seqs) {
          const tot = this.totalSeq;
          this.totalSeq = (this.totalSeq + 1) >>> 0;
          const oldest = this.firstRelSeq ?? sq;
          this.sock?.send(
            buildWrapper(this.cid, this.ourChan, tot, sq, oldest, this.unacked.get(sq), true),
            this.port, this.host, noop
          );
        }
        return;
      }
      case SDT_VEC.JOIN_REFUSE: {
        const reason = vdata.length > 16 ? vdata[vdata.length - 1] : null;
        this.refused = reason ?? 1;
        this.log('warn', `JOIN_REFUSE reason=${reason} (${JOIN_REFUSE_REASON[reason] ?? '?'})`);
        return;
      }
      case SDT_VEC.LEAVING:
        this.log('warn', 'device is leaving the session');
        this.emit('leaving');
        return;
      default:
    }
  }

  scanAssoc(blocks) {
    for (const { proto, payload } of blocks) {
      if (proto !== PROTO_SDT && proto !== null) continue;
      const mgmt = parseMgmt(payload);
      if (!mgmt) continue;
      if (mgmt.vec === MGMT.ACK) {
        this.onOurAck(mgmt.seq);
      } else if (mgmt.vec === MGMT.DECLARE && mgmt.proto === PROTO_DMP && this.encrypted && !this.recipAssocSent) {
        // reciprocal ASSOC0a MUST carry the device channel; with 0 the push
        // channel stays half-open and SETs are silently dropped
        this.recipAssocSent = true;
        this.sendReliable([clientBlock(1, PROTO_SDT, this.devChan ?? 0, mgmtAssociate())]);
        this.log('debug', 'device declared 0x102; reciprocal ASSOC0a sent');
      } else if (mgmt.vec === MGMT.ASSOCIATE && mgmt.proto === this.dmpProto && !this.protoOk) {
        this.protoOk = true;
        this.log('debug', 'device accepted our declaration; DMP enabled');
      }
    }
  }

  onOurAck(ackSeq) {
    for (const q of [...this.unacked.keys()]) {
      if (((ackSeq - q) >>> 0) < 0x80000000) this.unacked.delete(q);
    }
  }

  completeJoin() {
    this.joined = true;
    if (this.encrypted) {
      this.key = sessionKey(this.cid, this.deviceCid, this.ourChan, this.devChan);
      this.decoder = new DmpDecoder(this.key);
    }
    this.log('debug', `joined: us 0x${this.ourChan.toString(16)} device 0x${this.devChan.toString(16)}`);
    // early ack of the device's frontier, then declare our DMP protocol
    this.ackDevice();
    this.lastKeepalive = Date.now();
    this.sendReliable([clientBlock(1, PROTO_SDT, 0, mgmtDeclare(this.dmpProto))]);
  }

  handleDmp(dec) {
    for (const prop of dmpProps(dec)) {
      this.emit('dmp', prop);
      if (!TERMINAL_DMP_VECTORS.has(prop.vector)) continue;
      const waiters = this.waiters.get(prop.id);
      if (!waiters) continue;
      for (const w of [...waiters]) {
        if (!w.accepts.has(prop.vector)) continue;
        waiters.delete(w);
        w.resolve(prop);
      }
      if (!waiters.size) this.waiters.delete(prop.id);
    }
  }

  // -- request / response -----------------------------------------------------------------

  /**
   * The terminal reply for property `id` (`{ vector, id, value }`), or null on
   * timeout. Only GET_REPLY and GET_FAIL settle it: the device also sends SET
   * echoes and EVENTs for the same property, and taking one of those for the
   * answer would hand back a racing value.
   */
  expect(id, timeoutMs = this.requestTimeoutMs, accepts = GET_ANSWERS) {
    return new Promise((resolve) => {
      let settled = false;
      const waiter = { accepts, resolve: null };
      const done = (reply) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const set = this.waiters.get(id);
        if (set) {
          set.delete(waiter);
          if (!set.size) this.waiters.delete(id);
        }
        // nothing left outstanding: an idle session is not a silent one
        if (!this.waiters.size) this.awaitingSince = null;
        resolve(reply);
      };
      waiter.resolve = done;
      const timer = setTimeout(() => done(null), timeoutMs);
      if (!this.waiters.has(id)) this.waiters.set(id, new Set());
      this.waiters.get(id).add(waiter);
      if (this.awaitingSince === null) this.awaitingSince = Date.now();
    });
  }

  /** GET one property: `{ vector, id, value }`, or null when nothing came back. */
  async get(id, timeoutMs) {
    if (!this.ready) return null;
    const reply = this.expect(id, timeoutMs);
    this.sendDmp(propPdu(DMP.GET, id));
    return reply;
  }

  /** Properties in the groups one request may carry: one each encrypted, up to 8 of one kind in the clear. */
  chunks(ids) {
    if (this.encrypted) return ids.map((id) => [id]);
    const out = [];
    for (const kind of ['number', 'string']) {
      const same = ids.filter((id) => typeof id === kind);
      for (let i = 0; i < same.length; i += CLEAR_BATCH) out.push(same.slice(i, i + CLEAR_BATCH));
    }
    return out;
  }

  /**
   * GET many properties with a bounded number in flight. Silent ones are
   * retried once: the device answers every GET (a reply or a GET_FAIL), so
   * silence is a lost packet, never an absent property.
   */
  async getMany(ids, { concurrency = this.encrypted ? 6 : 2, retries = 1, timeoutMs } = {}) {
    const replies = new Map();
    let remaining = [...ids];
    for (let attempt = 0; attempt <= retries && remaining.length && this.ready; attempt += 1) {
      const queue = this.chunks(remaining);
      const worker = async () => {
        while (queue.length && this.ready) {
          const chunk = queue.shift();
          const waits = chunk.map((id) => this.expect(id, timeoutMs));
          this.sendDmp(propBatch(DMP.GET, chunk));
          for (const reply of await Promise.all(waits)) if (reply) replies.set(reply.id, reply);
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
      remaining = remaining.filter((id) => !replies.has(id));
    }
    return { replies, unanswered: remaining };
  }

  /** Asks for an EVENT whenever one of these changes. A unit may decline; the caller still polls. */
  subscribe(ids) {
    if (!this.ready) return;
    for (const chunk of this.chunks(ids)) this.sendDmp(propBatch(DMP.SUBSCRIBE, chunk));
  }

  /** SET with no read-back, for a property that cannot be read. Resolves with the refusal reason, or null. */
  async write(id, value, settleMs = 200) {
    if (!this.ready) throw new Error('the session is not open');
    let refused = null;
    const onDmp = (prop) => {
      if (prop.vector === DMP.SET_FAIL && prop.id === id && refused === null) refused = prop.value[0] ?? 1;
    };
    this.on('dmp', onDmp);
    try {
      const pdu = propPdu(DMP.SET, id, value);
      this.sendDmp(this.encrypted ? pdu : Buffer.concat([pdu, COMMIT_PDU]));
      await delay(settleMs);
      return refused;
    } finally {
      this.off('dmp', onDmp);
    }
  }

  /**
   * SET `id` to `value`, then read it back until it holds what was written or
   * `tries` run out. `{ ok, after, refused }`: `after` is the device's own
   * account of the property, `refused` its SET_FAIL reason or null.
   */
  async set(id, value, { tries = 5, gapMs = 200 } = {}) {
    const wanted = Buffer.from(value);
    let refused = await this.write(id, wanted, 50);
    const onDmp = (prop) => {
      if (prop.vector === DMP.SET_FAIL && prop.id === id && refused === null) refused = prop.value[0] ?? 1;
    };
    this.on('dmp', onDmp);
    try {
      let after = null;
      for (let i = 0; i < tries && this.ready; i += 1) {
        const reply = await this.get(id);
        if (reply?.vector === DMP.GET_REPLY) after = reply.value;
        if (refused !== null || after?.equals(wanted)) break;
        await delay(gapMs);
      }
      return { ok: refused === null && after !== null && after.equals(wanted), after, refused };
    } finally {
      this.off('dmp', onDmp);
    }
  }

  /**
   * SETs that belong together, sent as one: `pairs` is `[id, value]` in order.
   * `{ ok, refused, silent }`: `silent` when the unit answered nothing
   * afterwards, as one does that has left its address.
   */
  async setTogether(pairs, { tries = 4, gapMs = 300, timeoutMs = 700 } = {}) {
    if (!this.ready) throw new Error('the session is not open');
    const wanted = new Map(pairs.map(([id, value]) => [id, Buffer.from(value)]));
    let refused = null;
    let ok = false;
    let answered = false;
    const onDmp = (prop) => {
      if (prop.vector === DMP.SET_FAIL && wanted.has(prop.id) && refused === null) refused = prop.value[0] ?? 1;
    };
    this.on('dmp', onDmp);
    try {
      const pdus = [...wanted].map(([id, value]) => propPdu(DMP.SET, id, value));
      // in the clear, sends are paced apart, so these share one message
      if (this.encrypted) for (const pdu of pdus) this.sendDmp(pdu);
      else this.sendDmp(Buffer.concat([...pdus, COMMIT_PDU]));
      for (let i = 0; i < tries && this.ready && refused === null && !ok; i += 1) {
        await delay(gapMs);
        if (!this.ready) break;
        const { replies } = await this.getMany([...wanted.keys()], { retries: 0, timeoutMs });
        answered = replies.size > 0;
        ok = [...wanted].every(([id, value]) => replies.get(id)?.vector === DMP.GET_REPLY && replies.get(id).value.equals(value));
      }
      return { ok: ok && refused === null, refused, silent: !answered && refused === null };
    } finally {
      this.off('dmp', onDmp);
    }
  }
}
