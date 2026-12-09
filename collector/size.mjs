// Reads the pack size from a store's own listing name, e.g.
// "Abu Kass Indian White Basmati Rice 10Kg" -> { amount: 10, unit: 'kg', label: '10 kg' }
// "Nova Drinking Water 40×330ml"            -> { amount: 13.2, unit: 'litre', label: '40 × 330 ml' }
// Returns undefined when the name has no weight or volume.
const UNITS = {
  kg: ['kg', 1], kilo: ['kg', 1], g: ['kg', 0.001], gm: ['kg', 0.001], gram: ['kg', 0.001], grams: ['kg', 0.001],
  l: ['litre', 1], ltr: ['litre', 1], liter: ['litre', 1], litre: ['litre', 1], ml: ['litre', 0.001],
  litres: ['litre', 1], liters: ['litre', 1], ltrs: ['litre', 1], kgs: ['kg', 1], kilos: ['kg', 1], gms: ['kg', 0.001],
};
const U = String.raw`(kgs|kg|kilos|kilo|grams|gram|gms|gm|g|ml|ltrs|ltr|liters|liter|litres|litre|l)`;
const NUM = String.raw`(\d+(?:[.,]\d+)?)`;
const MULTI_A = new RegExp(String.raw`(\d+)\s*(?:x|×|\*)\s*` + NUM + String.raw`\s*` + U + String.raw`\b`);
const MULTI_B = new RegExp(NUM + String.raw`\s*` + U + String.raw`\s*(?:x|×|\*)\s*(\d+)\b`);
const SINGLE = new RegExp(NUM + String.raw`\s*` + U + String.raw`\b`, 'g');

const short = (u) => (UNITS[u][0] === 'kg' ? (UNITS[u][1] === 1 ? 'kg' : 'g') : UNITS[u][1] === 1 ? 'L' : 'ml');
const num = (s) => Number(s.replace(',', '.'));

export function readSize(name) {
  // "3+1L" (a free extra litre) is 4 L; "3-1l" on some listings means 3.1 L.
  const s = String(name)
    .toLowerCase()
    .replace(/(\d+(?:\.\d+)?)\s*\+\s*(\d+(?:\.\d+)?)/g, (_, a, b) => String(Number(a) + Number(b)))
    .replace(/(\d)\s*-\s*(\d)/g, '$1.$2');
  let m = s.match(MULTI_A);
  if (m) return multi(num(m[1]), num(m[2]), m[3]);
  m = s.match(MULTI_B);
  if (m) return multi(num(m[3]), num(m[1]), m[2]);
  const all = [...s.matchAll(SINGLE)];
  if (!all.length) return undefined;
  m = all[all.length - 1];
  const [base, f] = UNITS[m[2]];
  return { amount: +(num(m[1]) * f).toFixed(3), unit: base, label: `${num(m[1])} ${short(m[2])}` };
}

function multi(count, each, unit) {
  const [base, f] = UNITS[unit];
  return { amount: +(count * each * f).toFixed(3), unit: base, label: `${count} × ${each} ${short(unit)}` };
}
