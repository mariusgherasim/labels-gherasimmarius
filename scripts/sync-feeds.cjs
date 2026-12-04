#!/usr/bin/env node
// Sincronizare produse din feedurile XML 2Performant.
// Utilizare: pune fișierele .xml în folderul /feeds și rulează  node scripts/sync-feeds.cjs
// (sau dublu-click pe sync-feeds.bat). Scriptul:
//   1. citește toate feedurile, păstrează doar produsele active, cu preț și imagine
//   2. le clasifică automat în categorii/subcategorii (reguli în scripts/classify.cjs)
//   3. scrie src/data/products.json, public/data/s-<categorie>.json (căutare), public/data/explore.json
//   4. scrie feeds/_neclasificate.txt cu produsele pe care regulile nu le-au prins

const fs = require('fs');
const path = require('path');
const { XMLParser } = require('fast-xml-parser');
const { classify } = require('./classify.cjs');

const ROOT = path.join(__dirname, '..');
const FEEDS = path.join(ROOT, 'feeds');
const CATS = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/data/categories.json'), 'utf8'));
const MIN_DISCOUNT = 5;  // sub 5% reducere nu afișăm preț vechi / badge
const MAX_DISCOUNT = 80; // peste 80% e aproape sigur o eroare în feed → produsul NU intră pe site
// Printing Mall trimite prețuri greșite pentru echipamente (imprimante, plottere, scanere, videoproiectoare,
// distrugătoare): 1,00 lei când nu are preț, sau doar miile (2,0 în loc de 2.489,00 lei). Prețul real nu se
// poate reconstrui din feed, așa că aceste produse NU intră pe site și sunt notate în _preturi-suspecte.txt.
// Revin singure când magazinul corectează feedul.
const PM_EQUIP = /multifunc|imprimant|plotter|scan|videoproiector|distrug|bizhub|imageforce|e-studio|versalink|ecosys|laminator|ecotank (?:l|m|et)\d/i;
const PM_CONSUM = /flacon|cerneal|toner|cartus|banda|hartie|role|developer|unitate imagine|coli /i;
const PM_OFFICE = /konica|canon|epson|brother|\bhp\b|xerox|kyocera|toshiba|ricoh|lexmark|sharp|bundle|^set /i;
function brokenPrice(merchant, title, price) {
  if (merchant !== 'printingmall.ro' && merchant !== 'havit-romania.ro') return ''; // același sistem de feed, aceleași erori
  if (price <= 1.01) return `preț fictiv ${price} lei`;
  if (price < 100 && Number.isInteger(price) && PM_EQUIP.test(title) && !PM_CONSUM.test(title)) return `preț trunchiat ${price} lei (probabil ${price}.xxx lei)`;
  // piese și seturi de la brandurile mari de birou (unități imagine, bundle-uri): sub 50 lei fără bani = trunchiat
  if (price < 50 && Number.isInteger(price) && PM_OFFICE.test(title) && !/flacon|cerneal/i.test(title)) return `preț trunchiat ${price} lei (probabil ${price}.xxx lei)`;
  return '';
}

// Prețuri în orice format: "998.13", "998,13", "1.412,00", "1,412.00", "1 412,50", "998.13 RON"
function parsePrice(v) {
  let s = String(v ?? '').replace(/[^\d.,]/g, '');
  if (!s) return NaN;
  const lc = s.lastIndexOf(','), ld = s.lastIndexOf('.');
  if (lc > -1 && ld > -1) { // ambele: ultimul e separatorul zecimal
    s = lc > ld ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  } else if (lc > -1) { // doar virgulă: zecimală dacă are 1–2 cifre după, altfel separator de mii
    s = /,\d{1,2}$/.test(s) && (s.match(/,/g) || []).length === 1 ? s.replace(',', '.') : s.replace(/,/g, '');
  } else if (ld > -1 && (s.match(/\./g) || []).length > 1) { // "1.412.000"
    s = s.replace(/\.(?=\d{3}(\.|$))/g, '');
  } else if (ld > -1 && /^\d{1,3}\.\d{3}$/.test(s) && false) { /* "1.412" rămâne 1.412 */ }
  return parseFloat(s);
}
const suspect = [];
// ultimul preț corect cunoscut per produs — folosit când feedul trimite prețul trunchiat
const CACHE_FILE = path.join(__dirname, 'price-cache.json');
const priceCache = fs.existsSync(CACHE_FILE) ? (JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')).prices || {}) : {};
const repaired = [];

const subKnown = new Set(CATS.flatMap(c => c.subs.map(s => `${c.slug}/${s.slug}`)));
const hiddenSubs = new Set(CATS.flatMap(c => c.subs.filter(s => s.hidden).map(s => `${c.slug}/${s.slug}`)));

function hash(str) { // hash determinist pentru amestecarea produselor
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
const decode = (s) => String(s ?? '')
  .replace(/&amp;/g, '&').replace(/&amp;/g, '&').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16))).replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
  .replace(/\s+/g, ' ').trim();
const merchantShort = (name) => String(name).replace(/^https?:\/\//, '').replace(/\/$/, '').replace(/^www\./, '');

// Feeduri înlocuite: dacă au rămas în feeds/, NU le citim (altfel produsele ar apărea de două ori).
//   feed_294c775ef.xml — vechiul feed mezoni.ro (CSV), înlocuit din 04.12.2026 de feed_02b5741e3.xml (Google Merchant);
//                        2Performant dezactivează feedul CSV pe 04.01.2027.
const FEEDS_IGNORATE = ['feed_294c775ef.xml'];
const files = fs.existsSync(FEEDS) ? fs.readdirSync(FEEDS).filter(f => f.toLowerCase().endsWith('.xml') && !FEEDS_IGNORATE.includes(f.toLowerCase())) : [];
for (const f of FEEDS_IGNORATE) if (fs.existsSync(path.join(FEEDS, f))) console.log(`⚠️  ${f} e un feed înlocuit — îl ignor (îl poți șterge din feeds/).`);
if (!files.length) { console.error('Nu am găsit niciun .xml în folderul feeds/'); process.exit(1); }

const parser = new XMLParser({ ignoreAttributes: true, parseTagValue: false, trimValues: true, processEntities: false });
const products = [];
const seen = new Set();
const unclassified = [];
const perMerchant = {};

// citire pe bucăți: feedurile mari (mezoni ~200 MB) nu se încarcă întregi în memorie
function eachItem(file, cb) {
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(8 * 1024 * 1024);
  let rest = '', n;
  const dec = new (require('string_decoder').StringDecoder)('utf8');
  while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
    let chunk = rest + dec.write(buf.subarray(0, n));
    let start = 0, end;
    while ((end = chunk.indexOf('</item>', start)) !== -1) {
      const open = chunk.indexOf('<item>', start);
      if (open !== -1 && open < end) cb(parser.parse(chunk.slice(open, end + 7)).item);
      start = end + 7;
    }
    rest = chunk.slice(start);
  }
  fs.closeSync(fd);
}

// covoare la mezoni: aceeași variantă în mai multe mărimi → păstrăm o singură fișă (cea mai ieftină)
const COLLAPSE = new Set(['decoratiuni-textile/covoare']);
const sizeless = (t) => t.replace(/\d+([.,]\d+)?\s*[x×]\s*\d+([.,]\d+)?(\s*x\s*\d+)?\s*(cm|m)?/gi, '')
  .replace(/,?\s*\d+\s*(cm|m)\b/gi, '').replace(/\s+/g, ' ').replace(/[\s,\-–]+$/, '').trim();
const groups = new Map();

for (const f of files) {
  eachItem(path.join(FEEDS, f), (it) => {
    if (!it) return;
    const merchant = merchantShort(it.campaign_name || f);
    const st = (perMerchant[merchant] ||= { total: 0, kept: 0, inactive: 0, noClass: 0 });
    st.total++;
    if (String(it.product_active).toLowerCase() === 'false') { st.inactive++; return; }
    const title = decode(it.title);
    let price = parsePrice(it.price);
    const url = decode(it.aff_code);
    const image = decode(it.image_urls).split(',').map(s => s.trim()).find(Boolean) || '';
    if (!title || !(price > 0) || !url || !image) return;
    if (seen.has(url)) return;
    seen.add(url);
    let category = decode(it.category);
    let subcategory = decode(it.subcategory);
    // mezoni.ro, feedul Google Merchant (din 04.12.2026): <category> e mereu „Home & Garden”; categoria reală e în
    // <other_data>: „Home > Mobilier si saltele > Canapele si coltare” → „Mobilier si saltele > Canapele si coltare”
    // (același text ca în vechiul feed CSV, deci regulile MEZONI din classify.cjs rămân valabile).
    if (merchant.startsWith('mezoni') && /^home\s*&\s*garden$/i.test(category)) {
      category = decode(it.other_data).replace(/^Home\s*>\s*/i, '');
      subcategory = '';
    }
    const cls = classify(merchant, category, title, subcategory);
    if (cls === false) { st.excluded = (st.excluded || 0) + 1; return; } // exclus intenționat (ex: HAVIT de la Printing Mall)
    // prețuri greșite de la Printing Mall / HAVIT (vezi brokenPrice) → nu intră pe site
    const broken = brokenPrice(merchant, title, price);
    if (broken) {
      suspect.push(`${merchant}\t${broken} în feed\t${title}`);
      st.placeholder = (st.placeholder || 0) + 1;
      return;
    }
    if (!cls || !subKnown.has(cls.join('/'))) {
      st.noClass++;
      unclassified.push(`${merchant}\t${category}${subcategory ? ' > ' + subcategory : ''}\t${title}`);
      return;
    }
    let old = parsePrice(it.old_price);
    let pct = old > price ? Math.round(100 - (price / old) * 100) : 0;
    // Eroare cunoscută în feedul mobilalaguna: prețul vine rupt în două.
    //   sub 1.000 lei:  999,82   → price=82, old_price=999.0   → reconstruim exact
    //   peste 1.000 lei: 2.624,40 → price=40, old_price=2.62    → ultima cifră se pierde,
    //   așa că folosim ultimul preț corect cunoscut (scripts/price-cache.json), dacă se potrivește.
    const rawP = String(it.price ?? '').trim(), rawO = String(it.old_price ?? '').trim();
    const pid = `${merchant.split('.')[0]}-${it.product_id}`;
    if (merchant.includes('mobilalaguna') && /^\d{1,2}(\.0+)?$/.test(rawP) && /\d/.test(rawO)) {
      const cents = parseInt(rawP, 10), o = parseFloat(rawO.replace(',', '.'));
      let real = NaN, how = '';
      if (o >= 100) { // partea întreagă e completă
        real = parseInt(rawO.replace(/[.,]0+$/, '').replace(/[^\d]/g, ''), 10) + cents / 100; how = 'exact';
      } else if (/^\d+[.,]\d{3}$/.test(rawO)) { // „2.624” — mii cu 3 cifre, complet
        real = Math.round(o * 1000) + cents / 100; how = 'exact';
      } else if (o > 0) { // „2.62” / „2.4” / „12.3” — trunchiat, căutăm în cache
        const dec = (rawO.split(/[.,]/)[1] || '').length;          // câte cifre au rămas după punct
        // feedul ROTUNJEȘTE miile: 1.218 → „1.22”, 2.624 → „2.62”, 2.400 → „2.4”
        const half = Math.pow(10, 3 - dec) / 2;
        const lo = o * 1000 - half, hi = o * 1000 + half;
        const prev = priceCache[pid];
        if (prev && Math.floor(prev) >= lo && Math.floor(prev) < hi) {
          if (Math.round((prev % 1) * 100) === cents) { real = prev; how = 'din cache'; }
          // doar banii s-au schimbat (ex: 1.241,98 → 1.241,99): partea întreagă e cea cunoscută
          else { real = Math.floor(prev) + cents / 100; how = 'estimat: lei din cache + bani din feed'; }
        }
      }
      if (real > 0) {
        real = Math.round(real * 100) / 100;
        st.repaired = (st.repaired || 0) + 1;
        repaired.push(`${merchant}\tfeed: price=${rawP} old_price=${rawO}\t→ ${real.toFixed(2)} lei (${how})\t${title}`);
        price = real; old = NaN; pct = 0;
      } else {
        suspect.push(`${merchant}\tPREȚ PIERDUT în feed: price=${rawP} old_price=${rawO} (aprox. ${Math.round(o * 1000)},${String(cents).padStart(2, '0')} lei, prețul s-a schimbat față de ultimul cunoscut)\t${title}`);
        st.suspect = (st.suspect || 0) + 1;
        return;
      }
    }
    if (pct > MAX_DISCOUNT) {
      suspect.push(`${merchant}\tpreț ${it.price}\tpreț vechi ${it.old_price}\t-${pct}%\t${title}`);
      st.suspect = (st.suspect || 0) + 1;
      return;
    }
    if (pct < MIN_DISCOUNT) old = null;
    let brand = decode(it.brand);
    if (/^(de cas[aă] mobil[aă] italia|mobila laguna|paa[- ]?home|na|n\/a|-|0)$/i.test(brand)) brand = '';
    const prod = {
      id: `${merchant.split('.')[0]}-${it.product_id}`,
      title, price, old_price: old, brand, image, url,
      cat: cls[0], sub: cls[1], merchant,
    };
    if (COLLAPSE.has(`${prod.cat}/${prod.sub}`)) {
      const key = `${merchant}|${sizeless(title).toLowerCase()}`;
      const g = groups.get(key);
      if (g) {
        g.n++; st.merged = (st.merged || 0) + 1;
        if (price < g.p.price) { Object.assign(g.p, prod); }
        g.p.sizes = g.n;
        return;
      }
      groups.set(key, { p: prod, n: 1 });
    }
    products.push(prod);
    st.kept++;
  });
  console.log(`✓ ${f}`);
}

// petmagazin.ro și zoomania.ro (același grup) au ~3.000 de produse identice → o singură fișă pe produs.
// 18.11.2026: Zoomania e preferat (aprobă comisioanele în 30 de zile, Petmagazin în 60).
// Primul magazin din listă păstrează produsul comun; la celălalt, fișa dublă e scoasă (coloana „comasate”).
// Ca să schimbi magazinul preferat, inversează ordinea.
const DUP_PREFER = ['zoomania.ro', 'petmagazin.ro'];
{
  const key = (t) => t.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
  const have = new Set(products.filter(p => p.merchant === DUP_PREFER[0]).map(p => key(p.title)));
  const keep = products.filter((p) => {
    if (p.merchant !== DUP_PREFER[1] || !have.has(key(p.title))) return true;
    const st = perMerchant[p.merchant]; st.kept--; st.merged = (st.merged || 0) + 1;
    return false;
  });
  products.length = 0; for (const p of keep) products.push(p);
}

// actualizează cache-ul de prețuri (doar mobilalaguna, unde feedul strică prețurile)
for (const p of products) if (p.merchant.includes('mobilalaguna')) priceCache[p.id] = p.price;
fs.writeFileSync(CACHE_FILE, JSON.stringify({ _info: 'Ultimul preț corect cunoscut per produs (mobilalaguna). Se actualizează automat la fiecare sync. Nu-l șterge.', prices: priceCache }));

// ordine stabilă, amestecată între magazine
products.sort((a, b) => hash(a.id) - hash(b.id));

// ---------- products.json (folosit de Astro la build) ----------
// un produs pe rând: git salvează doar rândurile schimbate, repo-ul nu crește cu ~60 MB la fiecare sync
const lines = (arr) => '[\n' + arr.map(x => JSON.stringify(x)).join(',\n') + '\n]\n';
fs.writeFileSync(path.join(ROOT, 'src/data/products.json'), lines(products));

// ---------- search.json (căutare + sortare în browser, compact) ----------
const AFF = /^https:\/\/event\.2performant\.com\/events\/click\?ad_type=product_store&unique=([^&]+)&aff_code=676a7e7d9&campaign_unique=([^&]+)$/;
const dict = () => { const list = [], map = new Map(); return { list, id(v) { if (!map.has(v)) { map.set(v, list.length); list.push(v); } return map.get(v); } }; };
fs.mkdirSync(path.join(ROOT, 'public/data'), { recursive: true });
for (const f of fs.readdirSync(path.join(ROOT, 'public/data'))) if (/^s-.*\.json$|^search\.json$/.test(f)) fs.unlinkSync(path.join(ROOT, 'public/data', f));
// câte un fișier pe categorie (s-<categorie>.json) — browserul încarcă doar ce îi trebuie
for (const c of CATS) {
  const D = { s: dict(), b: dict(), m: dict(), ip: dict(), camp: dict() };
  const items = products.filter(p => p.cat === c.slug).map((p) => {
    const cut = p.image.lastIndexOf('/') + 1;
    const mm = p.url.match(AFF);
    return [
      p.title, p.price, p.old_price || 0,
      D.s.id(p.sub), D.b.id(p.brand), D.m.id(p.merchant),
      D.ip.id(p.image.slice(0, cut)), p.image.slice(cut),
      mm ? mm[1] : p.url, mm ? D.camp.id(mm[2]) : -1,
    ];
  });
  const shard = { v: 1, cat: c.slug, s: D.s.list, b: D.b.list, m: D.m.list, ip: D.ip.list, camp: D.camp.list, items };
  const head = JSON.stringify({ ...shard, items: [] }).replace(/\[\]\}$/, '');
  fs.writeFileSync(path.join(ROOT, `public/data/s-${c.slug}.json`), head + lines(items).trimEnd() + '}\n');
}

// ---------- explore.json (panoul de căutare: tipuri + branduri cu 12 produse) ----------
const mini = (p) => ({ t: p.title, p: p.price, o: p.old_price || 0, i: p.image, u: p.url, b: p.brand });
const pick = (arr, n) => {
  const withDisc = arr.filter(p => p.old_price), rest = arr.filter(p => !p.old_price);
  return [...withDisc.slice(0, Math.ceil(n / 2)), ...rest].slice(0, n).concat(withDisc.slice(Math.ceil(n / 2))).slice(0, n);
};
const bySub = {}, byBrand = {};
for (const p of products) {
  (bySub[`${p.cat}/${p.sub}`] ||= []).push(p);
  if (p.brand && !/^(oem|universal|chiny|taiwan|no brand|generic)$|\.ro$/i.test(p.brand) && !hiddenSubs.has(`${p.cat}/${p.sub}`)) (byBrand[p.brand] ||= []).push(p);
}
const explore = { subs: {}, brands: {} };
for (const [k, arr] of Object.entries(bySub)) {
  if (hiddenSubs.has(k)) continue;
  explore.subs[k] = { n: arr.length, items: pick(arr, 12).map(mini) };
}
const topBrands = Object.entries(byBrand).filter(([, a]) => a.length >= 8).sort((a, z) => z[1].length - a[1].length).slice(0, 80);
for (const [b, arr] of topBrands) {
  const cats = {};
  arr.forEach(p => { cats[p.cat] = (cats[p.cat] || 0) + 1; });
  const cat = Object.entries(cats).sort((a, z) => z[1] - a[1])[0][0];
  explore.brands[b] = { n: arr.length, cat, cats: Object.keys(cats), items: pick(arr, 12).map(mini) };
}
fs.writeFileSync(path.join(ROOT, 'public/data/explore.json'), JSON.stringify(explore));

fs.writeFileSync(path.join(FEEDS, '_neclasificate.txt'), unclassified.join('\n'));
fs.writeFileSync(path.join(FEEDS, '_preturi-suspecte.txt'), suspect.join('\n'));
fs.writeFileSync(path.join(FEEDS, '_preturi-reparate.txt'), repaired.join('\n'));

// ---------- raport ----------
console.log('\nMagazin'.padEnd(28), ' total', 'păstrate', 'inactive', 'neclasif.', 'comasate');
for (const [m, s] of Object.entries(perMerchant)) console.log(m.padEnd(27), String(s.total).padStart(6), String(s.kept).padStart(8), String(s.inactive).padStart(8), String(s.noClass).padStart(9), String(s.merged || 0).padStart(8));
const perCat = {};
products.forEach(p => { perCat[p.cat] = (perCat[p.cat] || 0) + 1; });
console.log('\nPe categorii:', perCat);
console.log(`\nTOTAL: ${products.length} produse · ${Object.keys(explore.brands).length} branduri în panoul de căutare`);
if (repaired.length) console.log(`🔧 ${repaired.length} prețuri rupte în feed (ex: 999 + 82 → 999,82 lei) au fost reparate → vezi feeds/_preturi-reparate.txt`);
if (suspect.length) console.log(`⚠ ${suspect.length} produse cu preț suspect sau pierdut în feed NU au intrat pe site → vezi feeds/_preturi-suspecte.txt`);
if (unclassified.length) console.log(`⚠ ${unclassified.length} produse neclasificate → vezi feeds/_neclasificate.txt`);
