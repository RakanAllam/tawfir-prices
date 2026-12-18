// Adds Ninja's prices (out/ninja.json, written once a day by ninja.mjs) to a
// prices.json result. Used by collect.mjs on every price run, and on its own
// right after the Ninja run:
//
//   node collector/ninja-merge.mjs   -> updates collector/out/prices.json
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

/** Merges Ninja into result (in place). Ninja prices on products that no longer exist are dropped. */
export async function mergeNinja(result) {
  let ninja;
  try {
    ninja = JSON.parse(await readFile(join(here, 'out', 'ninja.json'), 'utf8'));
  } catch {
    return 0; // no Ninja run yet
  }
  const known = new Set([...Object.keys(result.products ?? {}), ...Object.values(result.stores).flatMap((s) => Object.keys(s))]);
  result.products = { ...(result.products ?? {}) };
  for (const [id, p] of Object.entries(ninja.products ?? {})) {
    result.products[id] = p;
    known.add(id);
  }
  result.stores.ninja = Object.fromEntries(Object.entries(ninja.store ?? {}).filter(([id]) => known.has(id)));
  result.storeUpdatedAt = { ...(result.storeUpdatedAt ?? {}), ninja: ninja.generatedAt };
  return Object.keys(result.stores.ninja).length;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const file = join(here, 'out', 'prices.json');
  const result = JSON.parse(await readFile(file, 'utf8'));
  const n = await mergeNinja(result);
  result.generatedAt = new Date().toISOString(); // so the app takes the new file
  await writeFile(file, JSON.stringify(result) + '\n');
  console.log(`ninja: ${n} prices merged into prices.json`);
}
