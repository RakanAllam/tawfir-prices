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
