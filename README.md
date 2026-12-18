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
