// Ninja (ananinja.com) prices, once a day.
//
//   node collector/ninja.mjs   -> collector/out/ninja.json (+ collector/ninja-names.json)
//
// Every Saudi grocery product Ninja lists in its public sitemap is read from its
// own product page (price, stock and photo come from the page's schema.org
// Product data). Ninja's robots.txt allows product pages; only its search is
// disallowed, and this never uses it.
//
// Each Ninja product is then matched to a product Tawfir already has (Panda's
// listings): same brand, nearly the same words and the same pack size. A match
// gets a Ninja price on that product; everything else becomes a new product
// "nj<Ninja id>". The main collector (collect.mjs) merges out/ninja.json into
// prices.json on its next run.
//
// Arabic names come from the Arabic product page, read once per product and
// kept in ninja-names.json, so a daily run reads only the English pages.
//
// Polite: 3 requests at a time with a pause after each, an honest User-Agent.
// Prices are those Ninja shows on its website (its default delivery area).
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { readSize } from './size.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const USER_AGENT = 'TawfirPriceBot/1.0 (grocery price comparison; polite, once a day)';
const SITEMAP = 'https://web-assets.ananinja.com/sitemaps/sitemap.xml.gz';
const WORKERS = 5;
const PAUSE_MS = 300;
const TIMEOUT_MS = 20000;
const MAX_ARABIC_PER_RUN = 2500; // new Arabic names per run (first runs fill the rest over a few days)
const DEADLINE_MS = Number(process.env.NINJA_MINUTES ?? 200) * 60000; // stop reading pages after this
const GOOD_MATCH = 0.8;
const MIN_PRECISION = 0.6;
const started = Date.now();

// Ninja category -> Tawfir department. Order matters: a product listed in several
// categories takes the first one here. Promotion lists (weekly offers, family
// packs, seasonal tiles…) are left out; their products also sit in a real category.
const CATEGORIES = [
  ['dairy_eggs', 'dairy-eggs milk cheese healthy-milk-dairy'],
  ['fruit_veg', 'fruits-vegetables'],
  ['meat_poultry', 'fresh-poultry-meat'],
  ['bakery', 'bread-bakery'],
  ['ready_to_eat', 'deli ready-to-eat'],
  ['frozen', 'frozen-food ice-cream ss_ice_cream healthy-frozen'],
  ['drinks', 'juices fresh-juices soft-energy-drinks energy-drinks-malt water-ice healthy-drinks-1 iced-drinks coffee specialty-coffee coffee-now-dose tea'],
  ['pantry', 'breakfast oil-flour-cooking-needs oil-flour-cooking-needs-2 spices-seasoning pasta-rice-grains pasta-rice-grains-2 cooking-sauces canned-food dates noodles-asian-corner spreads-honey-cereals healthy-cooking-1 healthy-breakfast-1 nuts-seeds-dried-fruits'],
  ['snacks', 'healthy-snacks-1 salty-snacks sweets c-ies-gums chocolate-cakes biscuits-cookies wafer-waffel cake-biscuits ss_biscuit'],
  ['baby', 'baby-care diapers-wipes baby-bath-care baby-formula baby-food feeding-essentials'],
  ['household', 'cleaning-agents cleaning-tools detergents dishwashing tissues-rolls disposables-new disposable-cutlery air-fresheners-bakhoor laundry-additives household-gathering-essentials'],
  ['health', 'vitamins-supplements first-aid-supplies medicines-otc health-devices sports-nutrition quit-smoking-pharmacy elderly-care'],
  ['personal_care', 'skin-care hair-care bath-shower oral-care deodorants feminine-care men-care moisturizers perfumes-new women-perfumes-new men-perfumes-new lips-makeup face-makeup-makeup brow-eye-makeup korean-beauty lashes-lenses lashe nails makeup-tools-accessories women-accessories a-little-beauty-boost-beauty-focus-2026'],
  ['pets', 'cat dogs pets-essentials pets-hygiene-supplements other-pets'],
  ['electronics', 'electronics mobile-accessories video-games'],
  ['home_kitchen', 'dining-kitchen-tools gnf-appliances gnf-tools-home-improvement gnf-bath-bedding school-bags-lunch-box pens-pencils office-supplies school-supplies notebook drawing-coloring books-stories toddlers-kids-toys outdoor-games puzzles-building clay-slime cards-groups-games clothing auto-accessories'],
].flatMap(([category, slugs]) => slugs.split(' ').map((slug) => [slug, category]));
const CATEGORY_OF = new Map(CATEGORIES);
const RANK = new Map(CATEGORIES.map(([slug], i) => [slug, i]));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const decode = (s) =>
  s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;|&#x27;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();

async function get(url, accept = 'text/html') {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT, Accept: accept }, signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    return (buf[0] === 0x1f && buf[1] === 0x8b ? gunzipSync(buf) : buf).toString('utf8');
  } finally {
    clearTimeout(timer);
  }
}

const locs = (xml) => [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1].trim());
const ninjaId = (url) => url.match(/-(\d+)\/?$/)?.[1];

/** Every Saudi product URL, with the Tawfir department of its best category. */
async function discover() {
  const index = locs(await get(SITEMAP, 'application/xml'));
  const products = new Map(); // id -> { url, slug }
  for (const sm of index) {
    const slug = sm.match(/\/sitemaps\/sa\/en\/category\/([^/]+)\/sitemap\.xml\.gz$/)?.[1];
    if (!slug || !CATEGORY_OF.has(slug)) continue;
    let urls;
    try {
      urls = locs(await get(sm, 'application/xml'));
    } catch (e) {
      console.warn(`sitemap ${slug}: ${e.message ?? e}`);
      continue;
    }
    for (const url of urls) {
      const id = ninjaId(url);
      if (!id || !url.includes('/sa/en/product/')) continue;
      const had = products.get(id);
      if (!had || RANK.get(slug) < RANK.get(had.slug)) products.set(id, { url, slug });
    }
    await sleep(PAUSE_MS);
  }
  return products;
}

/** Title without Ninja's "Buy … | Ninja Saudi Arabia" (or the Arabic "اشتر … | نينجا …"). */
function readTitle(html) {
  const t = html.match(/<meta property="og:title" content="([^"]*)"/)?.[1] ?? html.match(/<title>([^<]*)/)?.[1];
  return t && decode(t).replace(/^(Buy|اشتر)\s+/, '').replace(/\s*\|\s*(Ninja|نينجا).*$/, '').trim();
}

/** Price and stock from the page's schema.org Product block (it sits JSON-escaped in the page). */
function readProductPage(html) {
  const name = readTitle(html);
  const flat = html.replace(/\\+"/g, '"');
  const ld = flat.indexOf('"@type":"Product"');
  if (!name || ld < 0) return undefined;
  const block = flat.slice(ld, ld + 4000);
  const price = Number(block.match(/"offers":\{[^}]*?"price":"?([0-9.]+)/)?.[1]);
  if (!(price > 0)) return undefined;
  if (/"priceCurrency":"(?!SAR)/.test(block.match(/"offers":\{[^}]*\}/)?.[0] ?? '')) return undefined;
  const availability = block.match(/"availability":"([^"]*)"/)?.[1] ?? '';
  const image = html.match(/<meta property="og:image" content="([^"]*)"/)?.[1];
  return {
    name,
    price,
    inStock: !/OutOfStock|SoldOut|Discontinued/i.test(availability),
    ...(image?.startsWith('https://') ? { image: decode(image) + (image.includes('?') ? '' : '?w=400&q=80') } : {}),
  };
}

/** Runs fn over items, WORKERS at a time, until done or the deadline. */
async function pool(items, fn) {
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < items.length && Date.now() - started < DEADLINE_MS) {
      const item = items[next++];
      await fn(item);
      if (++done % 500 === 0) console.log(`  ${done}/${items.length}`);
      await sleep(PAUSE_MS);
    }
  };
  await Promise.all(Array.from({ length: WORKERS }, worker));
  return done;
}

// ---- matching (same rules as the app's store check) ----

const STOP_WORDS = new Set(['with', 'and', 'the', 'for', 'full', 'fat', 'fresh', 'pack', 'pcs', 'piece', 'pieces']);
const SIZE_WORDS = /\b\d+(?:[.,]\d+)?\s*(?:x\s*\d+(?:[.,]\d+)?\s*)?(?:kgs?|g|gm|gms|grams?|l|ltrs?|litres?|liters?|ml|eggs?|pcs|pieces?|rolls?|bags?|sq\s*ft)\b/gi;
const words = (s) =>
  String(s)
    .toLowerCase()
    .replace(SIZE_WORDS, ' ')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOP_WORDS.has(w) && !/^\d+$/.test(w));
const COUNT = /(?:\bx\s*(\d+)\b|\b(\d+)\s*(?:x\s*)?(?:eggs?|pcs|pieces?|pc|count|ct|rolls?|bags?|sachets?|tablets?|capsules?|bottles?|cans?)\b|\bpack\s+of\s+(\d+)\b)/i;
const readCount = (s) => {
  const m = COUNT.exec(String(s));
  const n = m ? Number(m[1] ?? m[2] ?? m[3]) : NaN;
  return n > 0 ? n : undefined;
};

/** Ninja writes "550 gr" and "6 pcs 170 gm"; make those read like "550 g" and "6 x 170 gm". */
const normalize = (s) =>
  String(s)
    .replace(/(\d)\s*grs?\b/gi, '$1 g')
    .replace(/\b(\d+)\s*(?:pcs|pieces?)\s*(?:x\s*)?(\d+(?:[.,]\d+)?\s*(?:kg|g|gm|gms|ml|l|ltr)\b)/gi, '$1 x $2');

/** Both names must state the same size (weight, volume or piece count); no size at all is no match. */
function sameSize(a, b) {
  const x = readSize(a);
  const y = readSize(b);
  if (x || y) return !!x && !!y && x.unit === y.unit && Math.abs(x.amount - y.amount) / x.amount < 0.02 && packCount(a) === packCount(b);
  const n = readCount(a);
  return n !== undefined && n === readCount(b);
}

/** Pieces in the pack: "6 x 170 gm" → 6, "85g Cup x6" → 6, otherwise the count or 1 (same rule as the app). */
function packCount(s) {
  const multiPack = readSize(s)?.label.match(/^(\d+) × /);
  return multiPack ? Number(multiPack[1]) : (readCount(s) ?? 1);
}

// Words that make a different product of the same brand and size: fat level,
// sugar, flavour, form. Each one in either name must be in the other too.
const VARIANTS = new Set(
  ('low lite light skimmed skim zero diet free unsalted salted sweetened unsweetened spicy hot ' +
    'chocolate vanilla strawberry stawberry mango banana honey dates blueberry berries berry raspberry blackberry ' +
    'cereal fruits fruit mixed orange apple lemon mint caramel coffee tomato chicken beef ' +
    'shredded sliced slices block grated triangle triangles spreadable analogue drink kids').split(' '),
);
const variants = (name) => {
  const s = String(name).toLowerCase();
  const set = new Set(words(s).filter((w) => VARIANTS.has(w)));
  if (/\b0\s*%|\bfat\s*free\b/.test(s)) set.add('zero');
  if (/\blow\s*fat\b|\blite\b|\blight\b/.test(s)) set.add('low');
  return set;
};

/** 0–1: how well a Ninja name fits a Tawfir product's name; 0 for a different item. */
function score(target, raw) {
  const name = normalize(raw);
  const want = target.words;
  const have = words(name);
  if (!want.length || !have.length || !have.includes(want[0])) return 0;
  const a = target.variants;
  const b = variants(name);
  if (a.size !== b.size || [...a].some((v) => !b.has(v))) return 0;
  const wantSet = new Set(want);
  const haveSet = new Set(have);
  const recall = want.filter((w) => haveSet.has(w)).length / want.length;
  const precision = [...haveSet].filter((w) => wantSet.has(w)).length / haveSet.size;
  if (precision < MIN_PRECISION || !sameSize(target.name, name)) return 0;
  return recall;
}

/** Tawfir products a Ninja listing can join: Panda's listings, one unit each. */
function targets(prices) {
  const byBrand = new Map();
  for (const [pid, item] of Object.entries(prices.stores?.panda ?? {})) {
    if (item.qty !== 1 || item.similar || !item.name) continue;
    const t = { pid, name: normalize(item.name), words: words(item.name), variants: variants(item.name) };
    if (!t.words.length) continue;
    if (!byBrand.has(t.words[0])) byBrand.set(t.words[0], []);
    byBrand.get(t.words[0]).push(t);
  }
  return byBrand;
}

async function main() {
  const prices = JSON.parse(await readFile(join(here, 'out', 'prices.json'), 'utf8'));
  const namesFile = join(here, 'ninja-names.json');
  const arNames = JSON.parse(await readFile(namesFile, 'utf8').catch(() => '{}'));

  const found = await discover();
  console.log(`ninja: ${found.size} products in ${new Set([...found.values()].map((p) => p.slug)).size} categories`);

  const read = new Map(); // id -> page data
  let failed = 0;
  const limit = Number(process.env.NINJA_LIMIT) || Infinity; // for a quick local test
  const only = process.env.NINJA_ONLY; // one department, for a quick local test
  await pool([...found.entries()].filter(([, p]) => !only || CATEGORY_OF.get(p.slug) === only).slice(0, limit), async ([id, { url }]) => {
    try {
      const page = readProductPage(await get(url));
      if (page) read.set(id, page);
      else failed++;
    } catch {
      failed++;
    }
  });
  console.log(`ninja: read ${read.size} product pages, ${failed} without a price`);

  // Arabic names for products we don't have one for yet.
  const missing = [...read.keys()].filter((id) => !arNames[id]).slice(0, MAX_ARABIC_PER_RUN);
  await pool(missing, async (id) => {
    try {
      const name = readTitle(await get(found.get(id).url.replace('/sa/en/', '/sa/ar/')));
      if (name && /[؀-ۿ]/.test(name)) arNames[id] = name;
    } catch {
      // English name until a later run
    }
  });

  // Match to Panda's products, best pairs first, one Ninja listing per product.
  const byBrand = targets(prices);
  const pairs = [];
  for (const [id, page] of read) {
    const seen = new Set();
    for (const w of new Set(words(page.name))) {
      for (const t of byBrand.get(w) ?? []) {
        if (seen.has(t.pid)) continue;
        seen.add(t.pid);
        const s = score(t, page.name);
        if (s >= GOOD_MATCH) pairs.push({ id, pid: t.pid, s });
      }
    }
  }
  pairs.sort((a, b) => b.s - a.s);
  const matchOf = new Map();
  const taken = new Set();
  for (const p of pairs) {
    if (matchOf.has(p.id) || taken.has(p.pid)) continue;
    matchOf.set(p.id, p.pid);
    taken.add(p.pid);
  }

  const store = {};
  const products = {};
  for (const [id, page] of read) {
    const size = readSize(normalize(page.name));
    const pid = matchOf.get(id) ?? 'nj' + id;
    store[pid] = {
      price: page.price,
      listedPrice: page.price,
      qty: 1,
      inStock: page.inStock,
      name: page.name,
      url: found.get(id).url,
      ...(page.image ? { image: page.image } : {}),
      ...(size ? { size } : {}),
    };
    if (!matchOf.has(id)) {
      products[pid] = { category: CATEGORY_OF.get(found.get(id).slug), en: page.name, ar: arNames[id] ?? page.name, ...(size ? { size } : {}) };
    }
  }

  const out = { generatedAt: new Date().toISOString(), store, products };
  await mkdir(join(here, 'out'), { recursive: true });
  await writeFile(join(here, 'out', 'ninja.json'), JSON.stringify(out) + '\n');
  await writeFile(namesFile, JSON.stringify(arNames, null, 0) + '\n');
  console.log(
    `ninja: ${read.size} prices — ${matchOf.size} matched to existing products, ${Object.keys(products).length} new; ` +
      `${Object.keys(arNames).length} Arabic names (${missing.length} read this run); ${Math.round((Date.now() - started) / 60000)} min`,
  );
  if (read.size === 0) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
