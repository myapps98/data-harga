// Pengambil harga emas untuk aplikasi Buku Emas.
// Dijalankan otomatis oleh GitHub Actions (lihat .github/workflows/harga.yml),
// hasilnya disimpan ke harga.json lalu dibaca oleh aplikasi.
//
// Kalau satu sumber gagal, data lama sumber itu dipertahankan (tidak dikosongkan)
// dan pesan kesalahannya dicatat di bagian "errors".

import { readFile, writeFile } from 'node:fs/promises';

const OUT = 'harga.json';
const UA = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36';

const digits = (s) => Number(String(s).replace(/\D/g, '')) || 0;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function get(url, accept = 'text/html') {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: accept },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

// ---------- Antam (logammulia.com) ----------
// Harga ditampilkan lewat JavaScript, jadi halaman dibuka dengan browser tanpa layar.
//   "Harga Beli Emas Rp 2,495,000/gr" -> harga jual Antam (beli emas baru)
//   "Harga Jual Emas Rp 2,223,000/gr" -> buyback
async function antam() {
  const { chromium, devices } = await import('playwright');
  const browser = await chromium.launch();
  try {
    // Dibuka seperti HP Android, sama seperti yang dilakukan aplikasi
    const context = await browser.newContext({
      ...devices['Pixel 7'],
      locale: 'id-ID',
      timezoneId: 'Asia/Jakarta',
    });
    const page = await context.newPage();
    await page.goto('https://logammulia.com/', { waitUntil: 'domcontentloaded', timeout: 60_000 });
    const buyRe = /Harga\s+Beli\s+Emas\s*Rp\s*([\d.,]+)\s*\/\s*gr/i;
    const sellRe = /Harga\s+Jual\s+Emas\s*Rp\s*([\d.,]+)\s*\/\s*gr/i;
    const updRe = /Terakhir\s+diperbarui:\s*([^\n]+)/i;
    let last = '';
    for (let i = 0; i < 45; i++) {
      const text = await page.evaluate(() => (document.body && document.body.innerText) || '');
      last = text;
      const buy = text.match(buyRe);
      const sell = text.match(sellRe);
      if (buy && sell && digits(buy[1]) > 0 && digits(sell[1]) > 0) {
        return {
          perGram: { sell: digits(buy[1]), buyback: digits(sell[1]) },
          siteUpdated: text.match(updRe)?.[1]?.trim() ?? null,
        };
      }
      await page.waitForTimeout(1000);
    }
    // Catat petunjuk supaya penyebabnya bisa dilihat di harga.json
    const title = await page.title().catch(() => '');
    const snippet = last.replace(/\s+/g, ' ').trim().slice(0, 300);
    throw new Error(`Harga Antam tidak terbaca. Judul halaman: "${title}". Awal teks: ${snippet}`);
  } finally {
    await browser.close();
  }
}

// ---------- Galeri24 & merek Pegadaian (galeri24.co.id) ----------
// Kolom tabel: Berat | Harga Jual | Harga Buyback
const G24_TABLES = {
  galeri24: 'GALERI 24',
  ubs: 'UBS',
  lotus: 'LOTUS ARCHI',
  retro: 'ANTAM MULIA RETRO',
};
const G24_ROW = /<div[^>]*>\s*([\d.]+)\s*<\/div>\s*<div[^>]*>\s*Rp\s*([\d.]+)\s*<\/div>\s*<div[^>]*>\s*Rp\s*([\d.]+)\s*<\/div>/g;

function parseG24(html, title) {
  const titlePattern = title.trim().split(/\s+/).map(escapeRe).join('\\s+');
  // "Harga UBS" tidak tertukar dengan "Harga UBS DISNEY" karena judul harus diikuti "<"
  const header = new RegExp(`>\\s*Harga\\s+${titlePattern}\\s*<`).exec(html);
  if (!header) return null;
  const start = header.index + header[0].length;
  let end = html.indexOf('Diperbarui', start);
  if (end < 0) end = html.length;
  const section = html.slice(start, end);
  const sizes = [...section.matchAll(G24_ROW)]
    .map((m) => ({ weight: Number(m[1]), sell: digits(m[2]), buyback: digits(m[3]) }))
    .filter((r) => Number.isFinite(r.weight) && r.weight > 0);
  const before = html.slice(Math.max(0, header.index - 600), header.index);
  const upd = [...before.matchAll(/Diperbarui\s+([^<]+)</g)].pop()?.[1]?.trim() ?? null;
  return sizes.length ? { sizes, siteUpdated: upd } : null;
}

// ---------- UBS resmi (ubslifestyle.com) ----------
// Kolom: Pecahan | Harga Beli | Harga Jual (Buyback); hanya tabel pertama
const UBS_ROW = /([\d.]+)\s*Gram\s*<\/div>\s*<\/td>\s*<td[^>]*>\s*Rp\s*([\d.]+)\s*<\/td>\s*<td[^>]*>\s*Rp\s*([\d.]+)\s*<\/td>/gi;

async function ubsResmi() {
  const html = await get('https://ubslifestyle.com/harga-buyback-hari-ini/');
  const start = html.indexOf('<table');
  if (start < 0) throw new Error('Tabel UBS tidak ditemukan');
  let end = html.indexOf('</table>', start);
  if (end < 0) end = html.length;
  const seen = new Set();
  const sizes = [...html.slice(start, end).matchAll(UBS_ROW)]
    .map((m) => ({ weight: Number(m[1]), sell: digits(m[2]), buyback: digits(m[3]) }))
    .filter((r) => r.weight > 0 && !seen.has(r.weight) && seen.add(r.weight));
  if (!sizes.length) throw new Error('Tabel UBS tidak terbaca');
  return { sizes, siteUpdated: null };
}

// ---------- Emasku / Hartadinata (hrtagold.id) ----------
async function emasku() {
  const json = JSON.parse(await get('https://hrtagold.id/api/v1/brandings/price/one', 'application/json'));
  const d = json.data ?? {};
  const buyback = Number(d.buyback_price) || 0;
  const sell = Number(d.latest_price) || 0;
  if (!(buyback > 0 && sell > 0)) throw new Error('Harga Emasku tidak terbaca');
  // "2026-12-14T12:41:27Z" -> "2026-12-14 12:41"
  const upd = d.created_at ? String(d.created_at).replace('T', ' ').slice(0, 16) : null;
  return { perGram: { sell, buyback }, siteUpdated: upd };
}

// ---------- Jalankan semua ----------
async function main() {
  let old = {};
  try { old = JSON.parse(await readFile(OUT, 'utf8')); } catch { /* belum ada file */ }

  const now = new Date().toISOString();
  const brands = { ...(old.brands ?? {}) };
  const errors = {};

  async function run(key, fn) {
    try {
      brands[key] = { ...(await fn()), fetchedAt: now };
      console.log(`OK   ${key}`);
    } catch (e) {
      errors[key] = String(e?.message ?? e);
      console.log(`GAGAL ${key}: ${errors[key]}`);
    }
  }

  await run('antam', antam);
  await run('emasku', emasku);
  await run('ubs_resmi', ubsResmi);

  try {
    const html = await get('https://galeri24.co.id/harga-emas');
    for (const [key, title] of Object.entries(G24_TABLES)) {
      const t = parseG24(html, title);
      if (t) { brands[key] = { ...t, fetchedAt: now }; console.log(`OK   ${key}`); }
      else { errors[key] = `Tabel "${title}" tidak ditemukan`; console.log(`GAGAL ${key}`); }
    }
  } catch (e) {
    for (const key of Object.keys(G24_TABLES)) errors[key] = String(e?.message ?? e);
    console.log(`GAGAL galeri24.co.id: ${e?.message ?? e}`);
  }

  const out = { version: 1, updatedAt: now, brands, errors };
  await writeFile(OUT, JSON.stringify(out, null, 2) + '\n');

  // Gagal total (tidak ada satu pun sumber berhasil) -> tandai merah di GitHub Actions
  const total = 3 + Object.keys(G24_TABLES).length; // antam, emasku, ubs_resmi + tabel galeri24
  if (Object.keys(errors).length >= total) process.exitCode = 1;
}

main();
