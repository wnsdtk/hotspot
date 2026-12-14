// scripts/enrich-data.mjs — 给 summary-daily.json / narrative-ai.json 里的币补头像和市值（Dexscreener）
// 没有缺口时不发请求。
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const FILES = [
  { path: 'data/summary-daily.json', kind: 'coins' },
  { path: 'data/narrative-ai.json', kind: 'tokens' },
];

const UA = { accept: 'application/json', 'user-agent': 'hotspot-bot/1.0' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function jget(url) {
  const r = await fetch(url, { headers: UA });
  if (!r.ok) throw new Error('http ' + r.status);
  return r.json();
}

const docs = [];
const need = new Set();

function scan(obj, kind, doc) {
  if (!obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) { obj.forEach((x) => scan(x, kind, doc)); return; }
  for (const [k, v] of Object.entries(obj)) {
    if (k === kind && Array.isArray(v)) {
      for (const c of v) {
        if (c && c.ca && (!c.icon || !c.mcap)) need.add(String(c.ca).toLowerCase());
      }
    } else if (v && typeof v === 'object') {
      scan(v, kind, doc);
    }
  }
}

for (const f of FILES) {
  if (!existsSync(f.path)) continue;
  try {
    const d = JSON.parse(readFileSync(f.path, 'utf8'));
    docs.push({ ...f, data: d });
    scan(d, f.kind, null);
  } catch (e) { console.log('skip', f.path, e.message); }
}

const cas = [...need];
console.log('need icons/mcap:', cas.length);
if (!cas.length) process.exit(0);

const found = {};
for (let i = 0; i < cas.length; i += 25) {
  const batch = cas.slice(i, i + 25);
  try {
    const j = await jget('https://api.dexscreener.com/latest/dex/tokens/' + batch.join(','));
    for (const p of j.pairs || []) {
      const base = p.baseToken || {};
      const key = (base.address || '').toLowerCase();
      if (!key) continue;
      const vol = Number(p.volume && p.volume.h24) || 0;
      const prev = found[key];
      if (!prev || vol > prev.vol) {
        found[key] = {
          vol,
          icon: (p.info && p.info.imageUrl) || '',
          mcap: Number(p.fdv) || Number(p.marketCap) || 0,
        };
      }
    }
  } catch (e) { console.log('dexscreener fail', e.message); }
  await sleep(800);
}

let filled = 0, missing = 0;
function apply(obj, kind) {
  if (!obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) { obj.forEach((x) => apply(x, kind)); return; }
  for (const [k, v] of Object.entries(obj)) {
    if (k === kind && Array.isArray(v)) {
      for (const c of v) {
        if (!c || !c.ca) continue;
        const f = found[String(c.ca).toLowerCase()];
        if (f) {
          if (!c.icon && f.icon) { c.icon = f.icon; filled++; }
          if (!c.mcap && f.mcap) { c.mcap = f.mcap; filled++; }
        } else missing++;
      }
    } else if (v && typeof v === 'object') {
      apply(v, kind);
    }
  }
}

for (const doc of docs) {
  apply(doc.data, doc.kind);
  writeFileSync(doc.path, JSON.stringify(doc.data, null, 1) + '\n', 'utf8');
}
console.log('enriched fields:', filled, '| not found:', missing);
