// The manifest's products, built from the model table. `npm run build:manifest`
// writes them into soundbase-plugin.json; a test holds the two together.

import { MODELS } from './models.js';

export const PLUGIN_ID = 'shure-battery';
export const productId = (model) => `plugin:${PLUGIN_ID}/${model.id}`;
export const ROWS_KEY = `x.${PLUGIN_ID}.rows`;
export const BAYS_KEY = `x.${PLUGIN_ID}.bays`;
export const UNIT_KEY = `x.${PLUGIN_ID}.unit`;
/** SoundBase draws a charger as one card, which reads this channel. */
export const CARD_CHANNEL = 0;
/** The most rows the card's status column draws; the rest go in the line under it. */
export const COLUMN_ROWS = 8;

export const NETWORK_KEY = `x.${PLUGIN_ID}.network`;
/** What each dot stands for, for the settings dialog. */
export const LEGEND_KEY = `x.${PLUGIN_ID}.legend`;
/** Turns over on and off while any dot on the card flashes. */
export const BLINK_KEY = `x.${PLUGIN_ID}.blink`;

/** The dot of each kind of row: its colour, and whether it flashes. One with no tone is never lit. */
const DOTS = {
  low: { tone: 'destructive' },
  half: { tone: 'destructive', flash: true },
  nearly: { tone: 'success', flash: true },
  full: { tone: 'success' },
  fault: { tone: 'warning' },
  empty: {},
  unknown: {},
};
export const FLASHING = Object.freeze(Object.keys(DOTS).filter((dot) => DOTS[dot].flash));

/**
 * One bay's row: a dot and the bay's figures. An indicator has one colour, so
 * there is one per kind and the state picks which is drawn. A flashing one
 * reads the blink, a steady one its own kind.
 */
const row = (bay, extra) =>
  Object.entries(DOTS).map(([dot, { tone, flash }]) => ({
    type: 'indicator',
    ...(flash ? { bind: BLINK_KEY, on: true } : { bind: `${ROWS_KEY}.bay${bay}.dot`, on: tone ? dot : 'never' }),
    ...(tone ? { tone } : {}),
    labelFrom: { bind: `${ROWS_KEY}.bay${bay}.text` },
    visibleWhen: { bind: `${ROWS_KEY}.bay${bay}.dot`, equals: dot },
    ...extra,
  }));

/** One card per charger, one row per bay. */
export const layoutFor = (model) => ({
  channel: Array.from({ length: model.bays }, (_, i) => row(i + 1, i < COLUMN_ROWS ? {} : { region: 'footer' })).flat(),
});

const familyId = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-');

export const buildProducts = () =>
  MODELS.map((model) => ({
    deviceTypeId: productId(model),
    manufacturer: { id: 'shure', name: 'Shure' },
    model: { id: model.id, name: model.name, displayName: `Shure ${model.name}` },
    family: { id: familyId(model.family), name: model.family },
    capabilities: {
      name: true, identify: true, deviceProperties: true, warnings: true,
      ...(model.kind === 'battery' ? { storageMode: true } : {}),
    },
    traits: { isCharger: true, ...(model.rack ? { isRackDevice: true } : {}), channelCount: 1, slotCount: model.bays },
    layout: layoutFor(model),
  }));
