// scripts/enrich-data.mjs — 给 summary-daily / narrative-ai / trending 的代币补头像与市值
// Dexscreener 批量查；仍缺图标的用 GeckoTerminal 单个补（每条最多补 10 个，避免慢）
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const FILES = [
  { path: 'data/summary-daily.json', kind: 'coins' },
  { path: 'data/narrative-ai.json', kind: 'tokens' },
  { path: 'data/trending.json', kind: 'chains' },
];
const NET = { BSC: 'bsc', Solana: 'solana', Ethereum: 'eth' };
const UA = { accept: 'application/json', 'user-agent': 'hotspot-bot/1.0' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function jget(u, hdr = UA) {
  const r = await fetch(u, { headers: hdr });
  if (!r.ok) throw new Error('http ' + r.status);
  return r.json();
}

const docs = [];
const need = new Map(); // ca -> chainLabel(optional)

function scan(obj, kind, doc) {
  if (!obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) { obj.forEach((x) => scan(x, kind, doc)); return; }
  for (const [k, v] of Object.entries(obj)) {
    if (k === kind) {
      if (kind === 'chains' && v && typeof v === 'object' && !Array.isArray(v)) {
        for (const [ch, arr] of Object.entries(v)) {
          for (const c of arr || []) if (c && c.ca && (!c.icon || !c.mcap)) need.set(String(c.ca).toLowerCase(), ch);
        }
      } else if (Array.isArray(v)) {
        for (const c of v) if (c && c.ca && (!c.icon || !c.mcap)) need.set(String(c.ca).toLowerCase(), '');
      }
    } else if (v && typeof v === 'object') scan(v, kind, doc);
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

const cas = [...need.keys()];
console.log('need icons/mcap:', cas.length);

const found = {};
if (cas.length) {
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
          found[key] = { vol, icon: (p.info && p.info.imageUrl) || '', mcap: Number(p.fdv) || Number(p.marketCap) || 0 };
        }
      }
    } catch (e) { console.log('dexscreener fail', e.message); }
    await sleep(700);
  }
}

// GeckoTerminal 补图标（每条最多 10 个）
let geckoBudget = 10;
for (const [ca, chainLabel] of need) {
  const cur = found[ca] || {};
  if (cur.icon || geckoBudget <= 0) continue;
  const net = NET[chainLabel] || (String(ca).startsWith('0x') ? 'bsc' : 'solana');
  geckoBudget--;
  try {
    const g = await jget(`https://api.geckoterminal.com/api/v2/networks/${net}/tokens/${ca}`);
    const a = (g.data && g.data.attributes) || {};
    if (a.image_url) found[ca] = { ...cur, icon: a.image_url };
  } catch (e) { console.log('gecko fail', ca.slice(0, 10), e.message); }
  await sleep(400);
}

let filled = 0, missing = 0;
function apply(obj, kind) {
  if (!obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) { obj.forEach((x) => apply(x, kind)); return; }
  for (const [k, v] of Object.entries(obj)) {
    if (k === kind) {
      const list = kind === 'chains' && v && typeof v === 'object' && !Array.isArray(v)
        ? Object.values(v).flat() : (Array.isArray(v) ? v : []);
      for (const c of list) {
        if (!c || !c.ca) continue;
        const f = found[String(c.ca).toLowerCase()];
        if (f) {
          if (!c.icon && f.icon) { c.icon = f.icon; filled++; }
          if (!c.mcap && f.mcap) { c.mcap = f.mcap; filled++; }
        } else missing++;
      }
    } else if (v && typeof v === 'object') apply(v, kind);
  }
}

for (const doc of docs) {
  apply(doc.data, doc.kind);
  writeFileSync(doc.path, JSON.stringify(doc.data, null, 1) + '\n', 'utf8');
}
console.log('enriched fields:', filled, '| not found:', missing);
