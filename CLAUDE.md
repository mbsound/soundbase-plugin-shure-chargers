# Working on this plugin

A **SoundBase plugin** for Shure's networked battery chargers. SoundBase spawns
it as a child process and talks to it over HTTP and SSE; the plugin holds one
ACN (ANSI E1.17) session per charger. One charger is one device and
one card, with a row for each bay.

```
soundbase-plugin.json        identity, products, config fields, state keys, alerts
main.js                      shell bootstrap: never edit
adapter.js                   discovery, settings, and state for one charger
driver/
  acn/crypto.js              session key, stream cipher, block tag
  acn/pdu.js                 ACN root/SDT/DMP codec; properties by address or by key
  acn/session.js             AcnSession: one session, in either dialect
  acn/slp.js                 SLP discovery and the controller's advert
  chargers/models.js         the model table: every charger and what it has
  chargers/properties.js     addresses, codecs, and what the codes mean
  chargers/charger.js        Charger: a session, its state, its settings
  chargers/docked.js         DockMonitor: sessions with the transmitters in the bays
  chargers/network.js        network settings: checking a change, and its writes
  chargers/view.js           readings in words; notices
  chargers/products.js       the card layouts and the manifest's products
  fake/                      a fake unit, and the simulated chargers built on it
scripts/charger.mjs          discover / status / identify from the command line
scripts/build-manifest.mjs   writes the products into the manifest
```

## Rules

- **Never edit `main.js`**, and never implement HTTP, SSE or state patches:
  `@soundbase/plugin-shell` owns them.
- **`products` in the manifest is generated.** Change `models.js` or
  `products.js`, then run `npm run build:manifest`. A test holds them together.
- **The dialect comes from the advert.** `extVersion` of 1 or more means encrypted
  sessions; without it the session is in the clear, where every SET needs its
  commit PDU and sends are paced. Never guess it.
- **The sequence counters are 32-bit.** They run on past 0xffff; masking them to
  16 bits makes a long session stop being answered.
- **The component ID is mandatory and comes from discovery.** A join addressed to
  the wrong one gets no reply at all.
- **Every write reads back**, and the read-back is what is reported.
- **A property the unit refuses to read is left out**, not retried and not shown.
- **The card is channel 0.** SoundBase draws a product with `isCharger` as a
  single card that reads channel 0; state on any other channel is never shown.
  A command cannot name channel 0, so every setting is device-scoped.
- **A row is one indicator out of seven.** An indicator has one tone, so there is
  one per kind of dot and `visibleWhen` picks it. SoundBase has no flashing
  indicator: the flashing kinds bind to `blink`, which the adapter turns over
  every half second while a dot on the card needs it. The column holds eight rows;
  later ones go in the footer line.
- **Never publish `battery`.** SoundBase alerts on a low one, and a flat battery
  in a charger is not a fault.
- **Network settings are sent whole.** Address, subnet, gateway, then mode, through
  `setTogether`, after `problemWith` finds nothing wrong. A lone address can put
  a charger out of reach. The byte order comes from the charger's own current
  address; when that does not match the address it answers at, nothing is sent.
- **Slots fill left to right**, and bays are counted from 1.
- **Device ids are stable**: `net:<ip>` and `sim:<model>`. Projects store them.
- **Do not bump the `template` block.**

## Adding a charger

Add it to `MODELS` with its device types and function tag, run
`npm run build:manifest`, and add it to the simulator choices in
`pluginConfigFields`. If it reports something new, add the address to
`properties.js`, the field to `view.js`, and a value to `fake/simulated.js`.

## Checking a change

```sh
npm run doctor && npm run manifest && npm test && npm run smoke
```
