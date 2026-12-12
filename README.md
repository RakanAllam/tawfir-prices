# Tawfir prices

Grocery prices for the Tawfir app, read from **Panda** and **HungerStation**
public product pages 3 times a day (06:00, 12:00, 18:00 Riyadh time) by a
GitHub Actions workflow.

- Latest prices: [`collector/out/prices.json`](collector/out/prices.json)
- Which page is read for each product: [`collector/sources.json`](collector/sources.json)
  (`qty` = kg / litres / packs in that listing; price per unit = price ÷ qty)

The collector is polite: one page at a time, 1.5 s apart, an honest
User-Agent (`TawfirPriceBot/1.0`), only pages the stores' robots.txt allows.

Run by hand: `node collector/collect.mjs` (Node 22+), or press **Run workflow**
on the Actions tab. If a store moves a product page the run logs `FAILED` for
that item — update its `path` in `sources.json`.

## Amazon.sa (official API, hourly)

Amazon prices come from Amazon's official **Creators API**
(`collector/amazon.mjs`, run every hour by `.github/workflows/amazon.yml`), since
Amazon's terms don't allow reading its pages. Amazon's guidance is to keep offer
prices for at most 1 hour, so the app hides older ones.

- Needs repository secrets `AMAZON_CREDENTIAL_ID`, `AMAZON_CREDENTIAL_SECRET` and
  `AMAZON_PARTNER_TAG` (Associates Central → Creators API). Without them the job
  does nothing.
- Each product in `collector/products.json` is searched once; only a confident
  match (nearly all name words, same pack size) is kept in
  `collector/amazon-matches.json`. Fix a wrong match by editing or deleting its
  entry. "No match" is retried weekly; at most 25 new searches per run.
- `products.json` is exported from the app with `node scripts/export-products.mjs`.
- `collect.mjs` keeps the Amazon prices when it rewrites `prices.json`.

## Automatic matching (weekly)

`collector/match.mjs` (run on Mondays by `.github/workflows/match.yml`) finds a
store page for each product in `collector/products.json` that has none, whose
page failed in the last run, or that is linked to a "similar item". It adds
only confident matches to `sources.json`, marked `"auto": true`:

- the product's brand (first word) is in the listing name;
- at least 80% of the product's words are in the listing, and at least 60% of
  the listing's words are in the product (so "Garlic" never matches "Garlic &
  Herb Cream Cheese");
- every number in the product's name is in the listing (75 sq ft ≠ 50 sq ft);
- the same pack size (weight, volume or piece count);
- never a page already marked "similar" by hand.

Candidates: Panda's department pages the collector already reads (no extra
requests), and HungerStation's public product sitemap, each candidate page
fetched once to confirm (at most 60 pages a run, 1.5 s apart).
`collector/out/match-report.json` lists what was matched and what is still not
found. Run by hand with `node collector/match.mjs --dry-run` to see without saving.
