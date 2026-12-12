// Amazon.sa prices through Amazon's official Creators API (the successor to
// PA-API 5). Amazon's terms don't allow reading its pages automatically, so
// this is the only automatic source for Amazon.
//
//   node collector/amazon.mjs
//
// Needs three secrets (GitHub: Settings → Secrets → Actions), from Associates
// Central → Tools → Creators API:
//   AMAZON_CREDENTIAL_ID, AMAZON_CREDENTIAL_SECRET, AMAZON_PARTNER_TAG
// Without them it does nothing and exits cleanly.
//
// What it does:
// 1. Finds each Tawfir product on Amazon.sa once (SearchItems), keeping only a
//    confident match: nearly all words of the product name, and the same pack
//    size. Matches are saved in amazon-matches.json; "no match" is retried weekly.
// 2. Every run, reads the current price of every matched item (GetItems, 10 per
//    call) and writes them into out/prices.json as store "amazon".
//
// Amazon's guidance: offer data may be cached for 1 hour, so this runs hourly
// and the app hides Amazon prices older than an hour. The API allows 1 call a
// second and 8,640 a day at first; a run uses ~11 calls plus at most
// MAX_SEARCHES searches.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readSize } from './size.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const TOKEN_URL = 'https://api.amazon.co.uk/auth/o2/token'; // EU region, which includes Saudi Arabia
const API = 'https://creatorsapi.amazon/catalog/v1';
const MARKETPLACE = 'www.amazon.sa';
const RESOURCES = [
  'itemInfo.title',
  'itemInfo.productInfo',
  'itemInfo.externalIds',
  'offersV2.listings.price',
  'offersV2.listings.availability',
  'images.primary.medium',
];
const PAUSE_MS = 1100; // stay under 1 request a second
const MAX_SEARCHES = 25; // new products searched per run, so the first runs spread the load
const RETRY_NO_MATCH_DAYS = 7;
const GOOD_MATCH = 0.8;
const FOOD = new Set(['fruit_veg', 'dairy_eggs', 'meat_poultry', 'bakery', 'pantry', 'drinks', 'snacks', 'frozen', 'ready_to_eat']);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round2 = (n) => Math.round(n * 100) / 100;

// ---- matching (same rules as the app's store check: src/app/compare.tsx) ----

const STOP_WORDS = new Set(['with', 'and', 'the', 'for', 'full', 'fat', 'fresh', 'pack', 'pcs']);
const words = (s) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9؀-ۿ ]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOP_WORDS.has(w));

const COUNT = /(?:\bx\s*(\d+)\b|\b(\d+)\s*(?:x\s*)?(?:eggs?|pcs|pieces?|pc|count|ct|rolls?|bags?|sachets?|tablets?|capsules?|bottles?|cans?)\b|\bpack\s+of\s+(\d+)\b)/i;
function readCount(s) {
  const m = COUNT.exec(s);
  const n = m ? Number(m[1] ?? m[2] ?? m[3]) : NaN;
  return n > 0 ? n : undefined;
}

/** Pack size from the listing: weight/volume from the title, else Amazon's size field, else a piece count. */
function listingSize(item) {
  const title = item.itemInfo?.title?.displayValue ?? '';
  const sizeText = item.itemInfo?.productInfo?.size?.displayValue ?? '';
  const weight = readSize(title) ?? readSize(sizeText);
  if (weight) return weight;
  const count = readCount(title) ?? readCount(sizeText) ?? Number(item.itemInfo?.productInfo?.unitCount?.displayValue);
  return count > 1 ? { amount: count, unit: 'piece', label: `${count} pcs` } : undefined;
}

/** 0–1: how well a listing matches the product; 0 when the pack differs. */
function matchScore(product, item) {
  const title = item.itemInfo?.title?.displayValue ?? '';
  const size = listingSize(item);
  const m = product.measure;
  if (m && (!size || size.unit !== m.unit || Math.abs(size.amount - m.amount) / m.amount >= 0.02)) return 0;
  // Per-kg / per-litre products need the listing's weight or volume to price per unit.
  if (product.unit !== 'pack' && (!size || size.unit !== product.unit)) return 0;
  const count = m ? undefined : readCount(product.query);
  if (count !== undefined && size?.unit === 'piece' && size.amount !== count) return 0;
  if (count !== undefined && size?.unit !== 'piece') return 0;
  const want = words(product.query.replace(/\d+(\.\d+)?\s*(kg|g|l|ml|eggs?|pcs|pieces?)\b/gi, ''));
  const have = new Set(words(title));
  return want.filter((w) => have.has(w)).length / Math.max(want.length, 1);
}

// ---- Creators API ----

async function getToken(id, secret) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ grant_type: 'client_credentials', client_id: id, client_secret: secret, scope: 'creatorsapi::default' }),
  });
  if (!res.ok) throw new Error(`token: HTTP ${res.status} ${await res.text()}`);
  return (await res.json()).access_token;
}

async function call(token, operation, body) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(`${API}/${operation}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'x-marketplace': MARKETPLACE },
      body: JSON.stringify({ marketplace: MARKETPLACE, resources: RESOURCES, ...body }),
    });
    await sleep(PAUSE_MS);
    if (res.status === 429) {
      await sleep(5000 * (attempt + 1)); // throttled: back off
      continue;
    }
    if (!res.ok) throw new Error(`${operation}: HTTP ${res.status} ${await res.text()}`);
    return res.json();
  }
  throw new Error(`${operation}: throttled 3 times`);
}

/** The featured offer: price in SAR and stock. */
function readOffer(item) {
  const listing = item.offersV2?.listings?.[0];
  const money = listing?.price?.money;
  const price = Number(money?.amount);
  if (!listing || !(price > 0) || (money.currency && money.currency !== 'SAR')) return undefined;
  const type = listing.availability?.type ?? 'UNKNOWN';
  return { price, inStock: ['IN_STOCK', 'IN_STOCK_SCARCE', 'LEADTIME'].includes(type) };
}

/** A product's price per unit from the listing's own size (packs keep the pack price). */
function toFeedItem(product, item) {
  const offer = readOffer(item);
  if (!offer) return undefined;
  const size = listingSize(item);
  const perUnit = product.unit === 'pack' ? 1 : size?.unit === product.unit ? size.amount : undefined;
  if (!perUnit) return undefined;
  return {
    price: round2(offer.price / perUnit),
    listedPrice: offer.price,
    qty: perUnit,
    inStock: offer.inStock,
    name: item.itemInfo?.title?.displayValue ?? '',
    // Amazon requires its own link, with every parameter kept (it carries the partner tag).
    url: item.detailPageURL,
    ...(item.images?.primary?.medium?.url ? { image: item.images.primary.medium.url } : {}),
    ...(size ? { size } : {}),
    ...(item.itemInfo?.externalIds?.eans?.displayValues?.[0] ? { ean: item.itemInfo.externalIds.eans.displayValues[0] } : {}),
  };
}

const readJson = async (file, fallback) => {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
};

async function main() {
  const { AMAZON_CREDENTIAL_ID: id, AMAZON_CREDENTIAL_SECRET: secret, AMAZON_PARTNER_TAG: partnerTag } = process.env;
  if (!id || !secret || !partnerTag) {
    console.log('Amazon: no Creators API credentials set, skipping.');
    return;
  }
  const products = await readJson(join(here, 'products.json'), []);
  const matchesFile = join(here, 'amazon-matches.json');
  const matches = await readJson(matchesFile, {});
  const token = await getToken(id, secret);
  const now = new Date();

  // 1. Find products not matched yet (and retry old "no match" ones).
  const toSearch = products
    .filter((p) => {
      const m = matches[p.id];
      if (!m) return true;
      return m.none && now - new Date(m.checkedAt) > RETRY_NO_MATCH_DAYS * 864e5;
    })
    .slice(0, MAX_SEARCHES);
  for (const product of toSearch) {
    try {
      const data = await call(token, 'searchItems', {
        partnerTag,
        keywords: product.query,
        searchIndex: FOOD.has(product.category) ? 'GroceryAndGourmetFood' : 'All',
        itemCount: 10,
      });
      const items = data.searchResult?.items ?? [];
      let best;
      for (const item of items) {
        const score = matchScore(product, item);
        if (score >= GOOD_MATCH && readOffer(item) && (!best || score > best.score)) best = { item, score };
      }
      matches[product.id] = best
        ? { asin: best.item.asin, title: best.item.itemInfo?.title?.displayValue, matchedAt: now.toISOString() }
        : { none: true, checkedAt: now.toISOString() };
      console.log(`amazon search  ${product.id.padEnd(28)} ${best ? `${best.item.asin}  ${matches[product.id].title}` : 'no confident match'}`);
    } catch (e) {
      console.warn(`amazon search  ${product.id.padEnd(28)} FAILED: ${e.message ?? e}`);
    }
  }
  await writeFile(matchesFile, JSON.stringify(matches, null, 2) + '\n');

  // 2. Current prices of every matched item, 10 per call.
  const byAsin = new Map();
  for (const p of products) if (matches[p.id]?.asin) byAsin.set(matches[p.id].asin, p);
  const asins = [...byAsin.keys()];
  const out = {};
  const errors = [];
  for (let i = 0; i < asins.length; i += 10) {
    const batch = asins.slice(i, i + 10);
    try {
      const data = await call(token, 'getItems', { partnerTag, itemIds: batch, itemIdType: 'ASIN' });
      const items = (data.itemsResult ?? data.itemResults)?.items ?? [];
      for (const item of items) {
        const product = byAsin.get(item.asin);
        const feedItem = product && toFeedItem(product, item);
        if (feedItem) out[product.id] = feedItem;
        else if (product) errors.push({ storeId: 'amazon', productId: product.id, error: 'no SAR offer' });
      }
      for (const err of data.errors ?? []) errors.push({ storeId: 'amazon', error: `${err.code}: ${err.message}` });
    } catch (e) {
      errors.push({ storeId: 'amazon', error: String(e.message ?? e) });
      console.warn(`amazon getItems FAILED: ${e.message ?? e}`);
    }
  }

  // 3. Merge into prices.json, leaving the other stores as they are.
  const pricesFile = join(here, 'out', 'prices.json');
  const feed = await readJson(pricesFile, { generatedAt: now.toISOString(), stores: {}, errors: [] });
  if (Object.keys(out).length || !asins.length) {
    feed.stores.amazon = out;
    feed.storeUpdatedAt = { ...feed.storeUpdatedAt, amazon: now.toISOString() };
  }
  feed.errors = [...(feed.errors ?? []).filter((e) => e.storeId !== 'amazon'), ...errors];
  await mkdir(join(here, 'out'), { recursive: true });
  await writeFile(pricesFile, JSON.stringify(feed, null, 2) + '\n');
  console.log(`\nAmazon: ${Object.keys(out).length} prices from ${asins.length} matched items, ${errors.length} problems.`);
}

export { main, matchScore, toFeedItem, listingSize };

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
