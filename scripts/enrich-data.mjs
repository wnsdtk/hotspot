// scripts/enrich-data.mjs — 给 summary-daily.json 里的币补头像和市值（Dexscreener）
// 输出写回 data/summary-daily.json；没有新增缺口时不发请求。
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const PATH = 'data/summary-daily.json';
if (!existsSync(PATH)) { console.log('no summary-daily.json'); process.exit(0); }

const UA = { accept: 'application/json', 'user-agent': 'hotspot-bot/1.0' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function jget(url) {
  const r = await fetch(url, { headers: UA });
  if (!r.ok) throw new Error('http ' + r.status);
  return r.json();
}

const data = JSON.parse(readFileSync(PATH, 'utf8'));
const need = new Map(); // ca -> true
function scan(obj) {
  if (!obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) { obj.forEach(scan); return; }
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'coins' && Array.isArray(v)) {
      for (const c of v) {
        if (c && c.ca && (!c.icon || !c.mcap)) need.set(String(c.ca).toLowerCase(), true);
      }
    } else if (typeof v === 'object') {
      scan(v);
    }
  }
}
scan(data);

const cas = [...need.keys()];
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
function apply(obj) {
  if (!obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) { obj.forEach(apply); return; }
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'coins' && Array.isArray(v)) {
      for (const c of v) {
        if (!c || !c.ca) continue;
        const f = found[String(c.ca).toLowerCase()];
        if (f) {
          if (!c.icon && f.icon) { c.icon = f.icon; filled++; }
          if (!c.mcap && f.mcap) { c.mcap = f.mcap; filled++; }
        } else {
          missing++;
        }
      }
    } else if (typeof v === 'object') {
      apply(v);
    }
  }
}
apply(data);

// 只保留 coins 上的 icon/mcap 字段，其它不变
writeFileSync(PATH, JSON.stringify(data, null, 1) + '\n', 'utf8');
console.log('enriched fields:', filled, '| not found:', missing);
