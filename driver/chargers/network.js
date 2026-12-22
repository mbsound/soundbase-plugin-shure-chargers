// A charger's network settings: reading them, checking a change before it is
// sent, and what is written. A wrong change can put a charger out of reach, so
// nothing is sent until the whole of it makes sense.

import { ipToInt, isIpv4, sameSubnet } from '../netutil.js';
import { ADDR } from './properties.js';

export const AUTOMATIC = 'Automatic (DHCP)';
export const MANUAL = 'Manual';
export const NO_GATEWAY = '0.0.0.0';

/** Every property a change needs; a charger without one of them is not offered it. */
export const NETWORK_IDS = Object.freeze([ADDR.IP_MODE, ADDR.IP, ADDR.SUBNET, ADDR.GATEWAY, ADDR.STATIC_IP, ADDR.STATIC_SUBNET, ADDR.STATIC_GATEWAY]);

const swap = (n) => Buffer.from([n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, n >>> 24]).readUInt32BE(0);
const ipText = (n, swapped) => {
  if (n === null || n === undefined) return null;
  const v = swapped ? swap(n) : n;
  return [v >>> 24, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff].join('.');
};

/**
 * Whether the charger holds addresses low byte first, told from its current
 * address and the one it answers at: true or false, null when neither fits.
 */
export function isSwapped(unit, host) {
  if (unit.ip === null || unit.ip === undefined) return null;
  if (ipText(unit.ip, false) === host) return false;
  return ipText(unit.ip, true) === host ? true : null;
}

/** The settings in words: what is in use, and what a manual address would start from. */
export function networkOf(unit, swapped = false) {
  const at = (field) => ipText(unit[field], swapped);
  const current = { mode: unit.ipMode === 0 ? AUTOMATIC : unit.ipMode === 1 ? MANUAL : null, address: at('ip'), subnet: at('subnet'), gateway: at('gateway') };
  const manual = unit.ipMode === 1 ? { address: at('staticIp'), subnet: at('staticSubnet'), gateway: at('staticGateway') } : current;
  return { current, saved: { mode: current.mode, address: manual.address, subnet: manual.subnet, gateway: manual.gateway } };
}

export function isSubnetMask(mask) {
  if (!isIpv4(mask)) return false;
  const inverted = ~ipToInt(mask) >>> 0;
  return ipToInt(mask) !== 0 && (inverted & (inverted + 1)) === 0;
}

/** What is wrong with a change, in words, or null. */
export function problemWith({ mode, address, subnet, gateway }) {
  if (mode === AUTOMATIC) return null;
  if (mode !== MANUAL) return 'Choose an IP mode.';
  if (!isIpv4(address)) return 'The IP address is not valid.';
  const first = ipToInt(address) >>> 24;
  if (first === 0 || first === 127 || first >= 224) return 'A charger cannot use that IP address.';
  if (!isSubnetMask(subnet)) return 'The subnet mask is not valid.';
  const hosts = ~ipToInt(subnet) >>> 0;
  if (hosts < 3) return 'The subnet mask leaves no room for other devices.';
  const host = (ipToInt(address) & hosts) >>> 0;
  if (host === 0 || host === hosts) return 'That IP address is reserved in its subnet.';
  if (!isIpv4(gateway)) return 'The gateway is not valid. Use 0.0.0.0 for none.';
  if (gateway !== NO_GATEWAY && !sameSubnet(gateway, address, subnet)) return 'The gateway is not in the same subnet as the IP address. Use 0.0.0.0 for none.';
  if (gateway === address) return 'The gateway cannot be the charger’s own address.';
  return null;
}

export const isChange = (wanted, saved) =>
  wanted.mode !== saved.mode || (wanted.mode === MANUAL && ['address', 'subnet', 'gateway'].some((f) => wanted[f] !== saved[f]));

/** The writes a change takes, `[id, value]`, the mode last so that it finds the address in place. */
export function writesFor({ mode, address, subnet, gateway }, swapped = false) {
  const u32 = (ip) => {
    const out = Buffer.alloc(4);
    out.writeUInt32BE(swapped ? swap(ipToInt(ip)) : ipToInt(ip));
    return out;
  };
  return [
    ...(mode === MANUAL ? [[ADDR.STATIC_IP, u32(address)], [ADDR.STATIC_SUBNET, u32(subnet)], [ADDR.STATIC_GATEWAY, u32(gateway)]] : []),
    [ADDR.IP_MODE, Buffer.from([mode === MANUAL ? 1 : 0])],
  ];
}
