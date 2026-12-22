#!/usr/bin/env node
// Writes the products built from driver/chargers/models.js into
// soundbase-plugin.json. Run it after changing a model or the card layout.

import { readFileSync, writeFileSync } from 'node:fs';
import { buildProducts } from '../driver/chargers/products.js';

const file = new URL('../soundbase-plugin.json', import.meta.url);
const manifest = JSON.parse(readFileSync(file, 'utf8'));
manifest.products = buildProducts();
writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
process.stdout.write(`${manifest.products.length} products written\n`);
