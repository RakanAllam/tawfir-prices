// Finds store pages for Tawfir products automatically, so new products and
// broken links don't need fixing by hand in sources.json.
//
//   node collector/match.mjs            -> updates sources.json, writes out/match-report.json
//   node collector/match.mjs --dry-run  -> report only
//
// Looks for a page for every product (collector/products.json) that:
//   - has no page at a store yet,
//   - has a page that failed in the last run ("no price on page", HTTP 404 …), or
//   - is linked to a "similar item" (another brand or pack) — replaced only by an exact match.
// A page is only accepted on a confident match: the product's brand (first
// word), most of its other words, and the same pack size. Anything less stays
// as it is ("Not found" in the app), never a different product.
//
// Where candidates come from (polite, as allowed by each store's robots.txt):
//   Panda: the department pages the main collector already read (no extra requests).
//   HungerStation: its public product sitemap, then the product page itself to
//   confirm name, size and price (at most MAX_PAGE_CHECKS pages a run, 1.5 s apart).
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readSize } from './size.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const USER_AGENT = 'TawfirPriceBot/1.0 (grocery price comparison; polite, a few times a day)';
const HS_SITEMAP = 'https://hungerstation.com/sitemaps/sa-en/hmarket/products.xml';
const PAUSE_MS = 1500;
const TIMEOUT_MS = 20000;
const MAX_PAGE_CHECKS = 60;
const CANDIDATES_PER_PRODUCT = 3;
const GOOD_MATCH = 0.8; // share of the product's words in the listing (same as the app's store check)
const MIN_PRECISION = 0.6; // share of the listing's words in the product
const dryRun = process.argv.includes('--dry-run');

const decode = (s) =>
  s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;|&#x27;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- matching rules ----

const STOP_WORDS = new Set(['with', 'and', 'the', 'for', 'full', 'fat', 'fresh', 'pack', 'pcs', 'piece', 'pieces']);
const SIZE_WORDS = /\b\d+(?:[.,]\d+)?\s*(?:x\s*\d+(?:[.,]\d+)?\s*)?(?:kg|g|gm|l|ltr|ml|eggs?|pcs|pieces?|rolls?|bags?|sq\s*ft)\b/gi;
const words = (s) =>
  String(s)
    .toLowerCase()
    .replace(SIZE_WORDS, ' ')
    .replace(/[^a-z0-9؀-ۿ ]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOP_WORDS.has(w) && !/^\d+$/.test(w));

const COUNT = /(?:\bx\s*(\d+)\b|\b(\d+)\s*(?:x\s*)?(?:eggs?|pcs|pieces?|pc|count|ct|rolls?|bags?|sachets?|tablets?|capsules?|bottles?|cans?)\b|\bpack\s+of\s+(\d+)\b)/i;
function readCount(s) {
  const m = COUNT.exec(String(s));
  const n = m ? Number(m[1] ?? m[2] ?? m[3]) : NaN;
  return n > 0 ? n : undefined;
}

/** Every number in the product's name and size ("75" sq ft, "50" gallon) must be in the listing too. */
const numbers = (s) => (String(s).toLowerCase().match(/\d+(?:[.,]\d+)?/g) ?? []).map((n) => n.replace(',', '.'));

/**
 * 0–1 for a listing name against a product; 0 when it is a different item.
 * Both ways: the listing has nearly all the product's words (recall), and the
 * product has most of the listing's words (precision), so "Garlic" doesn't
 * match "Garlic & Herb Cream Cheese" and "Medium eggs" doesn't match "Large eggs".
 */
export function nameScore(product, name) {
  const want = words(product.query);
  const have = words(name);
  if (!want.length || !have.length) return 0;
  // The brand (first word) must be there, so another brand is never taken for this one.
  if (want.length > 1 && !have.includes(want[0])) return 0;
  const wantSet = new Set(want);
  const haveSet = new Set(have);
  const recall = want.filter((w) => haveSet.has(w)).length / want.length;
  const precision = [...haveSet].filter((w) => wantSet.has(w)).length / haveSet.size;
  if (precision < MIN_PRECISION) return 0;
  const listed = new Set(numbers(name));
  if (numbers(product.query).some((n) => !listed.has(n))) return 0;
  return recall;
}

/** The listing's size check; returns the qty (product units in the listing) or undefined. */
export function sizeQty(product, name) {
  const size = readSize(name);
  const m = product.measure;
  if (m) {
    if (!size || size.unit !== m.unit || Math.abs(size.amount - m.amount) / m.amount >= 0.02) return undefined;
    return 1;
  }
  const count = readCount(product.query);
  if (count !== undefined) return readCount(name) === count ? 1 : undefined;
  if (product.unit === 'pack') return 1;
  // Priced per kg / litre: the listing must say how much it holds.
  return size && size.unit === product.unit ? size.amount : undefined;
}

// ---- pages ----

async function fetchText(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,application/xml', 'Accept-Language': 'en' },
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

/** Name and price from a product page's schema.org data. */
function readProductPage(html) {
  const re = /<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi;
  for (const m of html.matchAll(re)) {
    let data;
    try {
      data = JSON.parse(m[1]);
    } catch {
      continue;
    }
    const stack = [data];
    while (stack.length) {
      const node = stack.pop();
      if (!node || typeof node !== 'object') continue;
      if (Array.isArray(node)) {
        stack.push(...node);
        continue;
      }
      const type = node['@type'];
      if (type === 'Product' || (Array.isArray(type) && type.includes('Product'))) {
        const offers = Array.isArray(node.offers) ? node.offers : [node.offers];
        const price = offers.map((o) => Number(o?.price ?? o?.lowPrice)).find((p) => p > 0);
        if (price && node.name) return { name: decode(String(node.name)), price };
      }
      if (node['@graph']) stack.push(node['@graph']);
    }
  }
  return undefined;
}

// ---- per store ----

/** Panda: department products the main collector already read (ids "pd…"). */
function pandaCandidates(prices, base) {
  return Object.entries(prices.stores?.panda ?? {})
    .filter(([id, item]) => id.startsWith('pd') && item.url?.startsWith(base) && item.price > 0)
    .map(([, item]) => ({ path: item.url.slice(base.length), name: item.name, inStock: item.inStock }));
}

/** HungerStation: product links from its sitemap, with the words of each link. */
async function hungerstationCandidates(base) {
  const xml = await fetchText(HS_SITEMAP);
  return [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)]
    .map((m) => m[1])
    .filter((url) => url.startsWith(base))
    .map((url) => {
      const path = url.slice(base.length);
      // "saha-white-eggs-medium-30-pieces-DI5886": drop the id, keep the words.
      return { path, slug: path.replace(/-[A-Z0-9]{6}$/, '').replace(/-/g, ' ') };
    });
}

async function main() {
  const sources = JSON.parse(await readFile(join(here, 'sources.json'), 'utf8'));
  const products = JSON.parse(await readFile(join(here, 'products.json'), 'utf8'));
  const prices = JSON.parse(await readFile(join(here, 'out', 'prices.json'), 'utf8').catch(() => '{}'));
  const failed = new Set((prices.errors ?? []).filter((e) => e.productId).map((e) => `${e.storeId}:${e.productId}`));
  const report = { at: new Date().toISOString(), matched: [], notFound: [] };
  let pageChecks = 0;

  const targets = (storeId) =>
    products.filter((p) => {
      const item = sources[storeId]?.items?.[p.id];
      return !item || failed.has(`${storeId}:${p.id}`) || item.similar;
    });

  const accept = (storeId, product, path, qty, name, why) => {
    const items = sources[storeId].items;
    items[product.id] = { path, qty, auto: true, matchedAt: report.at };
    report.matched.push({ storeId, productId: product.id, why, name, path });
    console.log(`${storeId.padEnd(14)} ${product.id.padEnd(28)} ${why.padEnd(8)} -> ${name}`);
  };
  // A page already marked "similar" by hand was judged not to be the product: never take it as exact.
  const rejected = (storeId, product, path) => {
    const item = sources[storeId].items[product.id];
    return !!item?.similar && item.path === path;
  };
  const reason = (storeId, product) =>
    !sources[storeId].items[product.id] ? 'new' : sources[storeId].items[product.id].similar ? 'similar' : 'broken';

  // Panda
  if (sources.panda) {
    const candidates = pandaCandidates(prices, sources.panda.base);
    for (const product of targets('panda')) {
      let best;
      for (const c of candidates) {
        if (rejected('panda', product, c.path)) continue;
        const score = nameScore(product, c.name);
        const qty = score >= GOOD_MATCH ? sizeQty(product, c.name) : undefined;
        if (qty !== undefined && (!best || score > best.score || (score === best.score && c.inStock && !best.c.inStock))) {
          best = { c, score, qty };
        }
      }
      if (best) accept('panda', product, best.c.path, best.qty, best.c.name, reason('panda', product));
      else report.notFound.push({ storeId: 'panda', productId: product.id, why: reason('panda', product) });
    }
  }

  // HungerStation
  if (sources.hungerstation) {
    let candidates = [];
    try {
      candidates = await hungerstationCandidates(sources.hungerstation.base);
    } catch (e) {
      console.warn(`hungerstation  sitemap FAILED: ${e.message ?? e}`);
    }
    for (const product of targets('hungerstation')) {
      const shortlist = candidates
        .map((c) => ({ c, score: nameScore(product, c.slug) }))
        .filter((x) => x.score >= GOOD_MATCH && !rejected('hungerstation', product, x.c.path))
        .sort((a, b) => b.score - a.score)
        .slice(0, CANDIDATES_PER_PRODUCT);
      let found;
      for (const { c } of shortlist) {
        if (pageChecks >= MAX_PAGE_CHECKS) break;
        pageChecks++;
        try {
          const page = readProductPage(await fetchText(sources.hungerstation.base + c.path));
          await sleep(PAUSE_MS);
          const qty = page && nameScore(product, page.name) >= GOOD_MATCH ? sizeQty(product, page.name) : undefined;
          if (qty !== undefined) {
            found = { path: c.path, qty, name: page.name };
            break;
          }
        } catch (e) {
          console.warn(`hungerstation  ${product.id.padEnd(28)} page FAILED: ${e.message ?? e}`);
        }
      }
      if (found) accept('hungerstation', product, found.path, found.qty, found.name, reason('hungerstation', product));
      else report.notFound.push({ storeId: 'hungerstation', productId: product.id, why: reason('hungerstation', product) });
    }
  }

  await mkdir(join(here, 'out'), { recursive: true });
  await writeFile(join(here, 'out', 'match-report.json'), JSON.stringify(report, null, 2) + '\n');
  if (!dryRun && report.matched.length) await writeFile(join(here, 'sources.json'), JSON.stringify(sources, null, 2) + '\n');
  console.log(`\n${report.matched.length} matched, ${report.notFound.length} still not found, ${pageChecks} pages checked${dryRun ? ' (dry run)' : ''}.`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
