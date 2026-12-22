// SLP (RFC 2608) as the Shure ACN devices use it: how a charger is found on the
// network, and how a controller announces itself before joining.
//
//   - Units register as `service:esta.dmp` or `service:esta.sdt`, so the browse
//     asks for both.
//   - They answer on UDP/8427 to the multicast group itself
//     (239.255.254.253:8427), so every socket that has joined the group on the
//     right interface hears them, whoever else holds the port. The browse asks
//     and listens on every interface.
//
// A reply carries everything a session needs:
//
//   (cid=…),(acn-fctn=CH_SBRC),(acn-uacn=…),
//   (csl-esta.dmp=esta.sdt/192.0.2.10:57383;esta.dmp/cd:<device type>),
//   (csl-esta.dmp.values=version:1_interfaceId:1_extVersion:1)
//
// The CID is mandatory: a JOIN addressed to a CID the device does not own is
// discarded with no reply of any kind.

import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import { localAddresses, localIpToward } from '../netutil.js';

export const SLP_PORT = 8427;
export const SLP_GROUP = '239.255.254.253';
export const SLP_SERVICE = 'service:esta.dmp';

// Shure derives a device's ACN CID from its MAC address:
// 00:0e:dd:00:00:01 -> DD000001-0000-11DD-A000-000EDDCCCCCC
export const SHURE_CID_TAIL = '000011dda000000eddcccccc';

const u16 = (n) => Buffer.from([(n >> 8) & 0xff, n & 0xff]);
const lenPrefixed = (b) => Buffer.concat([u16(b.length), b]);
const u24 = (n) => Buffer.from([(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]);

/** An SLPv2 Service Request for `service` in the DEFAULT scope. */
export function buildSrvRqst(service = SLP_SERVICE, xid = 1) {
  const body = Buffer.concat([
    Buffer.from([0, 0]), // flags
    Buffer.from([0, 0, 0]), // extension offset
    u16(xid),
    lenPrefixed(Buffer.from('en')),
    lenPrefixed(Buffer.alloc(0)), // previous responders
    lenPrefixed(Buffer.from(service)),
    lenPrefixed(Buffer.from('DEFAULT')),
    lenPrefixed(Buffer.alloc(0)), // predicate
  ]);
  return Buffer.concat([Buffer.from([0x02, 0x01]), u24(2 + 3 + body.length), body]);
}

/** The same question for units registered as `service:esta.sdt`, in the form they take it. */
export function buildSdtRqst(xid = 0x1234) {
  const type = Buffer.from('service:esta.sdt', 'latin1');
  const body = Buffer.concat([Buffer.alloc(2), lenPrefixed(type), Buffer.alloc(6)]);
  const rest = Buffer.concat([Buffer.from([0x20, 0x00]), Buffer.alloc(3), u16(xid), lenPrefixed(Buffer.from('en')), body]);
  return Buffer.concat([Buffer.from([0x02, 0x01]), u24(5 + rest.length), rest]);
}

export const isSrvRqst = (pkt) => pkt.length > 5 && pkt[0] === 0x02 && pkt[1] === 0x01;

/** `DD000001-0000-11DD-A000-000EDDCCCCCC` from 16 CID bytes. */
export function cidToString(cid) {
  const h = Buffer.from(cid).toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`.toUpperCase();
}

/** 16 CID bytes from any hex spelling, or null. */
export function cidFromString(text) {
  if (typeof text !== 'string') return null;
  const h = text.replace(/[-:]/g, '').toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(h)) return null;
  return Buffer.from(h, 'hex');
}

/**
 * The component advert a controller multicasts before joining. The device
 * builds its table of known controllers from these and only fully serves the
 * ones it recognises.
 */
export function buildAdvert({ cid, ip, port }) {
  const attrs =
    `(cid=${cidToString(cid)}),(acn-fctn=WWB6),(acn-uacn=WWB 6X),(acn-services=esta.dmp),` +
    `(csl-esta.dmp=esta.sdt/${ip}:${port};esta.dmp/cd:CCDA8E0A-E139-11DF-8C7A-0015C5F3F612),` +
    `(device-description=$:tftp://${ip}/$.ddl),` +
    `(csl-esta.dmp.values=version:1_interfaceId:1_extVersion:1)`;
  const ab = Buffer.from(attrs, 'latin1');
  const after = Buffer.concat([
    Buffer.from([0, 0]),
    Buffer.from([0, 0, 0]),
    Buffer.from([0x22, 0x3d]),
    Buffer.from([0, 2]),
    Buffer.from('en'),
    Buffer.from([0, 0]),
    u16(ab.length),
    ab,
    Buffer.from([0]),
  ]);
  return Buffer.concat([Buffer.from([0x02, 0x07]), u24(2 + 3 + after.length), after]);
}

/**
 * A device's SLP reply (or an attribute list in the same format) as a
 * `{ ip, port, cid, cidText, dcid, fctn, uacn, encrypted }` record, or null when
 * it names no esta.sdt endpoint. `dcid` is the device type; `encrypted` is the
 * dialect the unit's sessions use.
 */
export function parseSlpReply(pkt) {
  const text = Buffer.from(pkt).toString('latin1');
  const m = /esta\.sdt\/(\d{1,3}(?:\.\d{1,3}){3}):(\d+)/.exec(text);
  if (!m) return null;
  const cidMatch = /\(cid=([0-9A-Fa-f-]{32,40})\)/.exec(text);
  const cid = cidMatch ? cidFromString(cidMatch[1]) : null;
  return {
    ip: m[1],
    port: Number(m[2]),
    cid,
    cidText: cid ? cidToString(cid) : null,
    dcid: /esta\.dmp\/cd:([0-9A-Fa-f-]{36})/.exec(text)?.[1].toUpperCase() ?? null,
    encrypted: Number(/extVersion:(\d+)/.exec(text)?.[1] ?? 0) >= 1,
    // a value may itself contain a ')' ("SBRC (stage left)"); an attribute
    // ends at the ')' that is followed by the next attribute or the end
    fctn: /\(acn-fctn=(.*?)\)(?=,\(|\x00|$)/s.exec(text)?.[1] ?? null,
    uacn: /\(acn-uacn=(.*?)\)(?=,\(|\x00|$)/s.exec(text)?.[1] ?? null,
  };
}

/** A device's reply: `(cid=…),(acn-fctn=…),…` framed as an SLP SrvRply. */
export function buildDeviceAdvert({ cid, dcid, fctn, uacn, ip, port, encrypted }) {
  const attrs =
    `(cid=${cidToString(cid)}),(acn-fctn=${fctn}),(acn-uacn=${uacn}),(acn-services=esta.dmp),` +
    `(csl-esta.dmp=esta.sdt/${ip}:${port};esta.dmp/cd:${dcid}),` +
    `(device-description=$:tftp://${ip}/$.ddl),` +
    `(csl-esta.dmp.values=version:1_interfaceId:1${encrypted ? '_extVersion:1' : ''})`;
  const ab = Buffer.from(attrs, 'latin1');
  const body = Buffer.concat([
    Buffer.from([0, 0, 0, 0, 0, 0, 1]),
    lenPrefixed(Buffer.from('en')),
    Buffer.from([0, 0]),
    u16(ab.length),
    ab,
    Buffer.from([0]),
  ]);
  return Buffer.concat([Buffer.from([0x02, 0x02]), u24(2 + 3 + body.length), body]);
}

const bindSocket = (port, options = {}) =>
  new Promise((resolve, reject) => {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    sock.once('error', reject);
    sock.bind(port, options.address, () => {
      sock.removeListener('error', reject);
      resolve(sock);
    });
  });

const closeAll = (socks) => {
  for (const s of socks) {
    try {
      s.close();
    } catch {
      // already closed
    }
  }
};

/** The interfaces a browse asks and listens on: the one facing the first target, then every other. */
const browseAddresses = (targets, localIp) =>
  localIp ? [localIp].flat() : [...new Set([localIpToward(targets[0] ?? SLP_GROUP), ...localAddresses()].filter(Boolean))];

/**
 * Opens the sockets discovery uses:
 *
 *   - one per interface in `localIps`, on the well-known SLP port when it can
 *     be had, with that interface as its multicast egress and a membership of
 *     the group on it. The group request for an interface leaves by its own
 *     socket. One shared socket whose egress is switched between sends does
 *     not work: Node defers a send to the next tick, so every request left by
 *     whichever interface was set last and the others were never asked.
 *   - one on an ephemeral port for the addresses asked directly (and for a
 *     fake, which answers to the source port).
 *
 * Best effort throughout; no network is a normal case.
 */
async function openSlpSockets({ port, localIps, multicast, log }) {
  const direct = await bindSocket(0);
  const socks = [direct];
  const ifaces = [];
  let portRefused = false;
  if (multicast) {
    for (const localIp of localIps) {
      let sock;
      try {
        sock = await bindSocket(port);
      } catch (err) {
        if (!portRefused) log?.('warn', `could not bind UDP/${port} (${err.message}); another program holds it exclusively and replies sent to it will be missed`);
        portRefused = true;
        try {
          sock = await bindSocket(0);
        } catch {
          continue;
        }
      }
      try {
        sock.setMulticastTTL(4);
        sock.setMulticastInterface(localIp);
      } catch (err) {
        // an interface that will not send multicast (a tunnel) is skipped
        log?.('debug', `no multicast on ${localIp}: ${err.message}`);
        closeAll([sock]);
        continue;
      }
      try {
        sock.addMembership(SLP_GROUP, localIp);
      } catch (err) {
        log?.('debug', `multicast membership failed on ${localIp}: ${err.message}`);
      }
      socks.push(sock);
      ifaces.push({ sock, localIp });
    }
  }
  return { socks, ifaces, direct };
}

/** One round of requests: the group on every interface, and each direct target. */
function sendRequests({ ifaces, direct }, rqsts, port, targets) {
  for (const rqst of rqsts) {
    for (const { sock } of ifaces) sock.send(rqst, port, SLP_GROUP, () => {});
    for (const t of targets) if (t !== SLP_GROUP) direct.send(rqst, port, t, () => {});
  }
}

/**
 * Asks the wire for ACN devices and collects the replies.
 *
 * @param {object} options
 * @param {string[]} [options.targets] addresses to ask directly (unicast)
 * @param {boolean} [options.multicast=true] also ask the whole segment
 * @param {number} [options.port=8427] the SLP port the devices listen on
 * @param {number} [options.timeoutMs=1500]
 * @param {string|string[]} [options.localIp] the interface(s) to ask on; every interface when absent
 * @param {boolean} [options.stopWhenTargetsAnswer] resolve as soon as every
 *   target has answered instead of waiting out the timeout; defaults to true
 *   for a unicast-only ask and false for a browse, which wants the whole segment
 * @param {(level: string, msg: string) => void} [options.log]
 * @returns {Promise<Array<ReturnType<typeof parseSlpReply> & { from: string }>>}
 */
export async function slpDiscover({
  targets = [],
  multicast = true,
  port = SLP_PORT,
  timeoutMs = 1500,
  localIp,
  stopWhenTargetsAnswer = !multicast,
  log,
} = {}) {
  const set = await openSlpSockets({ port, localIps: browseAddresses(targets, localIp), multicast, log });
  const found = new Map();
  const rqst = [buildSrvRqst(), buildSdtRqst()];

  return new Promise((resolve) => {
    let done = false;
    let again = null;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(again);
      closeAll(set.socks);
      resolve([...found.values()]);
    };
    const timer = setTimeout(finish, timeoutMs);
    for (const s of set.socks) {
      s.on('message', (msg, rinfo) => {
        const reply = parseSlpReply(msg);
        if (!reply) return;
        const key = reply.cidText ?? `${reply.ip}:${reply.port}`;
        if (!found.has(key)) found.set(key, { ...reply, from: rinfo.address });
        // every direct target has answered: no need to wait out the timer
        if (
          stopWhenTargetsAnswer &&
          targets.length &&
          targets.every((t) => [...found.values()].some((f) => f.from === t || f.ip === t))
        )
          finish();
      });
      s.on('error', () => {});
    }
    sendRequests(set, rqst, port, targets);
    // The group was joined a moment ago. On a network with IGMP snooping the
    // switch may not be forwarding it to this port yet, and the reply to the
    // first request is then lost; a one-shot lookup asks once more.
    if (multicast && timeoutMs >= 900) {
      again = setTimeout(() => {
        if (!done) sendRequests(set, rqst, port, []);
      }, 400);
    }
  });
}

/**
 * A standing SLP browse: holds its sockets and group memberships open, asks
 * the segment every `intervalMs`, keeps a table of who answered and when, and
 * forgets anyone silent for `expireMs`. The adapter's discoverDevices reads
 * the table and returns at once, which is what a once-a-second poll from the
 * shell needs.
 *
 * The sockets stay open between rounds on purpose. Opening and closing them
 * every round joined and left the multicast group every few seconds: a
 * snooping switch was asked to start forwarding the group at the very moment
 * the request went out, replies that beat it were lost, and so was anything
 * that arrived after the listening window had shut. They are reopened only
 * when the machine's interfaces change.
 */
export class SlpBrowser extends EventEmitter {
  constructor({ targets = [], multicast = true, port = SLP_PORT, intervalMs = 3000, expireMs = 15000, log, filter, localIps = null } = {}) {
    super();
    this.targets = targets;
    this.multicast = multicast;
    this.port = port;
    this.intervalMs = intervalMs;
    this.expireMs = expireMs;
    this.log = log;
    this.localIps = localIps; // the interfaces to ask on; null for every one
    this.filter = filter ?? (() => true);
    this.table = new Map();
    this.others = new Map(); // cid hex -> the last advert of a device the filter leaves out
    this.timer = null;
    this.ticking = false;
    this.running = false;
    this.set = null;
    this.setKey = null;
    this.rqst = [buildSrvRqst(), buildSdtRqst()];
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.tick();
    this.timer = setInterval(() => this.tick(), this.intervalMs);
    this.timer.unref?.();
  }

  stop() {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.closeSockets();
  }

  closeSockets() {
    if (this.set) closeAll(this.set.socks);
    this.set = null;
    this.setKey = null;
  }

  /** The interfaces to ask on from the next round; null for every one. */
  setInterfaces(localIps) {
    this.localIps = localIps;
  }

  setTargets(targets) {
    this.targets = [...targets];
  }

  async tick() {
    if (this.ticking || !this.running) return;
    this.ticking = true;
    try {
      const localIps = this.localIps ?? browseAddresses(this.targets);
      const key = localIps.join(',');
      if (!this.set || key !== this.setKey) {
        // first round, or an interface came or went (a cable, a DHCP lease)
        this.closeSockets();
        const set = await openSlpSockets({ port: this.port, localIps, multicast: this.multicast, log: this.log });
        if (!this.running) {
          closeAll(set.socks);
          return;
        }
        for (const s of set.socks) {
          s.on('message', (msg, rinfo) => this.onMessage(msg, rinfo));
          s.on('error', () => {});
        }
        this.set = set;
        this.setKey = key;
      }
      sendRequests(this.set, this.rqst, this.port, this.targets);
    } catch (err) {
      this.log?.('warn', `SLP browse failed: ${err?.message || err}`);
    } finally {
      this.ticking = false;
      this.prune();
    }
  }

  onMessage(msg, rinfo) {
    const reply = parseSlpReply(msg);
    if (!reply) return;
    if (!this.filter(reply)) {
      // not one of ours to list, but worth knowing where it answers: a transmitter
      // in a charging bay is looked up here by its CID
      if (reply.cid) this.others.set(reply.cid.toString('hex'), { ...reply, from: rinfo.address, lastSeen: Date.now() });
      return;
    }
    const now = Date.now();
    const key = reply.cidText ?? `${reply.ip}:${reply.port}`;
    const known = this.table.get(key);
    this.table.set(key, { ...reply, from: rinfo.address, lastSeen: now, firstSeen: known?.firstSeen ?? now });
    if (!known) this.emit('found', reply);
  }

  prune(now = Date.now()) {
    for (const [key, entry] of this.others) if (now - entry.lastSeen > this.expireMs * 4) this.others.delete(key);
    for (const [key, entry] of this.table) {
      if (now - entry.lastSeen > this.expireMs) {
        this.table.delete(key);
        this.emit('lost', entry);
      }
    }
  }

  /** Any device, listed or not, with this ID (32 hex digits) heard within `maxAgeMs`; null otherwise. */
  lookupCid(cidHex, maxAgeMs = this.expireMs) {
    const now = Date.now();
    const id = String(cidHex).toLowerCase();
    const other = this.others.get(id);
    if (other && now - other.lastSeen <= maxAgeMs) return other;
    for (const entry of this.table.values()) if (entry.cid?.toString('hex') === id && now - entry.lastSeen <= maxAgeMs) return entry;
    return null;
  }

  /** Everyone heard from within the expiry window. */
  devices() {
    this.prune();
    return [...this.table.values()];
  }

  /**
   * The unit at `ip`, when the browse heard it (with its CID) within
   * `maxAgeMs`; null otherwise. Lets a connect skip its own SLP round.
   */
  lookup(ip, maxAgeMs = this.intervalMs * 2 + 1000) {
    const now = Date.now();
    for (const entry of this.table.values()) {
      if ((entry.ip === ip || entry.from === ip) && entry.cid && now - entry.lastSeen <= maxAgeMs) return entry;
    }
    return null;
  }
}
