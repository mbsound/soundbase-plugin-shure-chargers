#!/usr/bin/env node
// Look at real chargers from the command line. Reads only, except `identify`.
//
//   npm run charger -- discover            every charger that answers
//   npm run charger -- status <ip>         everything one reports
//   npm run charger -- identify <ip>       flash it for five seconds

import { slpDiscover } from '../driver/acn/slp.js';
import { Charger } from '../driver/chargers/charger.js';
import { modelOf } from '../driver/chargers/models.js';
import { bayViews, moduleName } from '../driver/chargers/view.js';
import { delay, isIpv4 } from '../driver/netutil.js';

const [command, ip] = process.argv.slice(2);
const say = (line = '') => process.stdout.write(`${line}\n`);
const fail = (message) => { process.stderr.write(`${message}\n`); process.exit(1); };

if (command === 'discover') {
  const units = (await slpDiscover({ timeoutMs: 4000 })).filter((u) => modelOf(u));
  for (const u of units) say(`${modelOf(u).name.padEnd(10)} ${u.ip.padEnd(15)} port ${u.port}  ${u.encrypted ? 'encrypted' : 'clear'}`);
  say(units.length ? '' : 'No charger answered. Check the network, and that no firewall is blocking UDP port 8427.');
} else if ((command === 'status' || command === 'identify') && isIpv4(ip ?? '')) {
  const advert = (await slpDiscover({ targets: [ip], timeoutMs: 6000, stopWhenTargetsAnswer: true })).find((u) => u.ip === ip || u.from === ip);
  const model = modelOf(advert);
  if (!advert?.cid) fail(`Nothing answered at ${ip}.`);
  if (!model) fail(`The unit at ${ip} (${advert.fctn}) is not a charger this plugin knows.`);
  const charger = new Charger({ endpoint: advert, model, log: (level, m) => (level === 'debug' ? null : process.stderr.write(`[${level}] ${m}\n`)) });
  try {
    await charger.connect();
    if (command === 'identify') {
      const { ok } = await charger.identify(true);
      say(ok ? 'Flashing' : 'Refused');
      await delay(5000);
      await charger.identify(false);
    } else {
      const { unit, slots } = charger.state;
      say(`${model.name} "${unit.name ?? ''}"  serial ${unit.serial ?? '?'}  firmware ${unit.firmware ?? '?'}  (${advert.encrypted ? 'encrypted' : 'clear'})`);
      say(JSON.stringify(unit));
      slots.forEach((s, i) => say(`slot ${i + 1}: ${moduleName(model, s) || ''} ${JSON.stringify(s)}`));
      bayViews(model, charger.state, charger.docked()).forEach((v, i) => say(`bay ${i + 1}: ${v.state} ${JSON.stringify(charger.state.bays[i])}`));
      if (model.kind === 'dock') say(`docked: ${charger.docked().map((c) => c ?? '-').join(' ')}`);
      if (charger.absent.size) say(`not on this unit: ${[...charger.absent].map((id) => (typeof id === 'number' ? `0x${id.toString(16).padStart(8, '0')}` : id)).join(' ')}`);
    }
  } finally {
    await charger.close();
  }
} else {
  fail('usage: npm run charger -- discover | status <ip> | identify <ip>');
}
process.exit(0);
