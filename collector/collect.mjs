// Tawfir price collector.
//
// Reads each product page listed in sources.json, takes the price and stock
// from the page's schema.org Product data (the standard machine-readable block
// shops publish for search engines), converts it to a price per unit, and
// writes prices.json.
//
//   node collector/collect.mjs            -> collector/out/prices.json
//   node collector/collect.mjs --app      -> also copies it into the app
//
// Stores with "listings" in sources.json also have whole departments read from
// their category pages (30 products a page, English and Arabic). Those products
// are published in prices.json under "products" so the app can show them.
//
// Polite by design: one request at a time, a pause between requests, an
// honest User-Agent, and only pages the stores' robots.txt allows.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { readSize } from './size.mjs';
import { pandaId, readListing } from './listing.mjs';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const USER_AGENT = 'TawfirPriceBot/1.0 (grocery price comparison; polite, a few times a day)';
const PAUSE_MS = 1500;
const TIMEOUT_MS = 20000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const decode = (s) =>
  s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
const round2 = (n) => Math.round(n * 100) / 100;

/** Every schema.org Product object found in the page's JSON-LD blocks. */
function findProducts(html) {
  const found = [];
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
      if (type === 'Product' || (Array.isArray(type) && type.includes('Product'))) found.push(node);
      if (node['@graph']) stack.push(node['@graph']);
    }
  }
  return found;
}

/** The store's own product photo (first https image on the page's product data). */
function readImage(product) {
  const list = Array.isArray(product.image) ? product.image : [product.image];
  for (const i of list) {
    const url = typeof i === 'string' ? i : i?.url ?? i?.contentUrl;
    if (typeof url === 'string' && url.startsWith('https://')) {
      // HungerStation's originals are ~3 MB; its image server resizes on request.
      return url.includes('.dhmedia.io/') && !url.includes('?') ? url + '?width=400' : url;
    }
  }
  return undefined;
}

function readOffer(product) {
  const offers = Array.isArray(product.offers) ? product.offers : [product.offers];
  for (const o of offers) {
    if (!o) continue;
    const price = Number(o.price ?? o.lowPrice);
    if (!Number.isFinite(price) || price <= 0) continue;
    if (o.priceCurrency && o.priceCurrency !== 'SAR') continue;
    const availability = String(o.availability ?? '');
    return { price, inStock: !/OutOfStock|SoldOut|Discontinued/i.test(availability) };
  }
  return undefined;
}

async function fetchPage(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'text/html', 'Accept-Language': 'en' },
      signal: ctrl.signal,
      redirect: 'follow',
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

const MAX_PAGES = 80;

/** One department, page by page, in one language: Map of Panda id -> card. */
async function readDepartment(cfg, slug, locale, result, storeId) {
  const cards = new Map();
  for (let page = 1; page <= MAX_PAGES; page++) {
    const url = cfg.listingBase.replace('{locale}', locale) + slug + (page > 1 ? `?page=${page}` : '');
    let found;
    try {
      found = readListing(await fetchPage(url), locale);
    } catch (e) {
      result.errors.push({ storeId, productId: `listing:${slug}:${locale}:${page}`, url, error: String(e.message ?? e) });
      break;
    }
    await sleep(PAUSE_MS);
    const fresh = found.filter((c) => !cards.has(c.id));
    for (const c of fresh) cards.set(c.id, c);
    if (fresh.length === 0) break; // past the last page
  }
  return cards;
}

/**
 * Whole departments from the store's category pages. Products already listed
 * by hand in sources.json keep their own entry; the rest get id "pd<Panda id>".
 */
async function collectListings(storeId, cfg, out, result) {
  // Panda id -> hand-listed product id, so a hand item whose own page failed
  // can still take its price from the category page.
  const handIds = new Map(Object.entries(cfg.items).map(([pid, i]) => [pandaId(i.path), pid]));
  let added = 0;
  for (const [slug, category] of Object.entries(cfg.listings)) {
    const en = await readDepartment(cfg, slug, 'en', result, storeId);
    const ar = await readDepartment(cfg, slug, 'ar', result, storeId);
    for (const [id, c] of en) {
      if (handIds.has(id)) {
        const pid = handIds.get(id);
        const item = cfg.items[pid];
        if (!out[pid] && item.qty === 1 && !item.similar) {
          const size = readSize(c.name);
          out[pid] = { price: c.price, listedPrice: c.price, qty: 1, inStock: c.inStock, name: c.name, url: cfg.base + item.path, ...(c.image ? { image: c.image } : {}), ...(size ? { size } : {}) };
          result.errors = result.errors.filter((e) => !(e.storeId === storeId && e.productId === pid));
        }
        continue;
      }
      const productId = 'pd' + id;
      if (result.products[productId]) continue; // also in an earlier department
      const a = ar.get(id);
      const size = readSize(c.name) ?? readSize(c.sizeText ?? '');
      result.products[productId] = {
        category,
        en: c.name,
        ar: a?.name ?? c.name,
        ...(size ? { size } : c.sizeText ? { sizeLabel: [c.sizeText, a?.sizeText ?? c.sizeText] } : {}),
      };
      out[productId] = {
        price: c.price,
        listedPrice: c.price,
        qty: 1,
        inStock: c.inStock,
        name: c.name, // (the product's own name; kept for the "Similar item" label)
        url: cfg.base + c.path,
        ...(c.image ? { image: c.image } : {}),
        ...(size ? { size } : {}),
      };
      added++;
    }
    console.log(`${storeId.padEnd(14)} department ${slug}: ${en.size} products (${ar.size} in Arabic)`);
  }
  console.log(`${storeId.padEnd(14)} ${added} products from category pages`);
}

async function main() {
  const sources = JSON.parse(await readFile(join(here, 'sources.json'), 'utf8'));
  const result = { generatedAt: new Date().toISOString(), stores: {}, products: {}, errors: [] };

  for (const [storeId, cfg] of Object.entries(sources)) {
    if (storeId.startsWith('_')) continue;
    const out = (result.stores[storeId] = {});
    for (const [productId, item] of Object.entries(cfg.items)) {
      const url = cfg.base + item.path;
      try {
        const html = await fetchPage(url);
        const product = findProducts(html)[0];
        const offer = product && readOffer(product);
        if (!offer) throw new Error('no price on page');
        out[productId] = {
          price: round2(offer.price / item.qty),
          listedPrice: offer.price,
          qty: item.qty,
          inStock: offer.inStock,
          name: decode(String(product.name ?? '').trim()),
          url,
          ...(readImage(product) ? { image: readImage(product) } : {}),
          // Pack size as the store writes it in its own listing name.
          ...(readSize(product.name) ? { size: readSize(product.name) } : {}),
          ...(item.similar ? { similar: true } : {}),
        };
        console.log(`${storeId.padEnd(14)} ${productId.padEnd(15)} ${offer.price.toFixed(2).padStart(7)} SAR  ${offer.inStock ? '' : '(out of stock) '}${out[productId].name}`);
      } catch (e) {
        result.errors.push({ storeId, productId, url, error: String(e.message ?? e) });
        console.warn(`${storeId.padEnd(14)} ${productId.padEnd(15)} FAILED: ${e.message ?? e}`);
      }
      await sleep(PAUSE_MS);
    }
    if (cfg.listings) await collectListings(storeId, cfg, out, result);
  }

  // Keep stores collected by other jobs (Amazon, hourly: amazon.mjs) and their times.
  try {
    const previous = JSON.parse(await readFile(join(here, 'out', 'prices.json'), 'utf8'));
    for (const [id, items] of Object.entries(previous.stores ?? {})) if (!(id in sources)) result.stores[id] = items;
    if (previous.storeUpdatedAt) result.storeUpdatedAt = previous.storeUpdatedAt;
    result.errors.push(...(previous.errors ?? []).filter((e) => !(e.storeId in sources)));
  } catch {
    // no previous file
  }

  const json = JSON.stringify(result, null, 2) + '\n';
  await mkdir(join(here, 'out'), { recursive: true });
  await writeFile(join(here, 'out', 'prices.json'), json);
  if (process.argv.includes('--app')) {
    await writeFile(join(here, '..', 'src', 'data', 'live', 'prices.json'), json);
  }
  const ok = Object.values(result.stores).reduce((n, s) => n + Object.keys(s).length, 0);
  console.log(`\n${ok} prices collected, ${result.errors.length} failed.`);
  if (ok === 0) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
