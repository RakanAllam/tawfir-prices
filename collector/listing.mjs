// Reads Panda category pages (panda.sa/<locale>/c/<slug>?page=N): each page
// shows up to 30 product cards with link, name, pack size, price and photo.
// Reading the category pages instead of every product page keeps the
// collector light on Panda's site (one request covers 30 products).

const decode = (s) =>
  s
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim();

/** Panda's numeric product id at the end of a product path ("...-33016"). */
export const pandaId = (path) => /(?:^|-)(\d+)\/?$/.exec(path)?.[1];

/**
 * Product cards on one category page.
 * @returns {{path: string, id: string, name: string, sizeText?: string, price: number, image?: string, inStock: boolean}[]}
 */
export function readListing(html, locale) {
  const out = [];
  const seen = new Set();
  // The name link of each card: <a title="Name" href="/en/p/slug-123">
  const re = new RegExp(`<a[^>]*title="([^"]*)"[^>]*href="/${locale}/p/([^"]+)"`, 'g');
  let m;
  while ((m = re.exec(html))) {
    const path = m[2].replace(/\/$/, '');
    const id = pandaId(path);
    if (!id || seen.has(id)) continue;
    // The card around this link: photo and pack size before it, price after it.
    const before = html.slice(Math.max(0, m.index - 4000), m.index);
    const cardStart = before.lastIndexOf(`href="/${locale}/p/${m[2]}"`);
    const head = cardStart >= 0 ? before.slice(cardStart) : '';
    const after = html.slice(m.index, m.index + 2500);
    const priceMatch = /alt="SAR"[^>]*>(?:<[^>]+>)*\s*<p[^>]*>([\d.,]+)<\/p>/.exec(after);
    const price = priceMatch ? Number(priceMatch[1].replace(/,/g, '')) : NaN;
    if (!(price > 0)) continue;
    const img = /images\.todoorstep\.com%2F([^&"]+?)(?:&amp;|")/.exec(head);
    const sizeText = /<div[^>]*>([^<]{1,40})<\/div><hr/.exec(head)?.[1];
    const cardEnd = after.indexOf('Add to cart');
    const card = after.slice(0, cardEnd > 0 ? cardEnd + 40 : 1500);
    seen.add(id);
    out.push({
      path,
      id,
      name: decode(m[1]),
      ...(sizeText ? { sizeText: decode(sizeText) } : {}),
      price,
      ...(img ? { image: ('https://images.todoorstep.com/' + decodeURIComponent(img[1])).replace(/\?t=$/, '') } : {}),
      inStock: !/out of stock|نفذت|غير متوفر|Notify me|أعلمني/i.test(card),
    });
  }
  return out;
}
