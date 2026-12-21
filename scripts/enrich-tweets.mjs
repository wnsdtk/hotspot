// enrich-tweets.mjs — 用 fxtwitter 补全引用/回复对象的账号、头像、配图，
// 并把 Telegram 预览图（cdn4.telesco.pe，会过期 404）换成 X 的真实媒体。
// 结果同时写回 tweet-store.json，否则下一轮 fetch_loop 会从 store 重建
// tweets-history.json，把补全的字段冲掉。
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const STORE_PATH = 'tweet-store.json';
const FILES = ['data/tweets-history.json', 'data/tweets.json'];
const SINCE_DAYS = 8; // 历史保留 7 天
const UA = { accept: 'application/json', 'user-agent': 'Mozilla/5.0 hotspot-bot' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_PER_RUN = Number(process.env.FX_MAX) || 60;
const CONCURRENCY = Number(process.env.FX_CONCURRENCY) || 5;
const MAX_FAILS = 3;
const VERSION = 3;

export function tweetIdFromUrl(u) {
  const m = String(u || '').match(/status\/(\d+)/);
  return m ? m[1] : '';
}

function videoUrl(it) {
  if (!it) return '';
  if (it.url) return it.url;
  const variants = Array.isArray(it.variants) ? it.variants : [];
  const mp4 = variants.find((v) => v && (v.container === 'mp4' || /mp4/i.test(v.content_type || '') || /\.mp4(\?|$)/i.test(v.url || '')));
  if (mp4 && mp4.url) return mp4.url;
  return (variants[0] && variants[0].url) || '';
}

// 一条推文自带 / 链接卡片的媒体
function mediaOf(obj) {
  const arr = [];
  const media = obj && obj.media;
  if (media) {
    if (Array.isArray(media.all) && media.all.length) {
      for (const it of media.all) {
        if (!it) continue;
        if (it.type === 'photo' || it.type === 'image') {
          if (it.url) arr.push({ url: it.url, type: 'img' });
        } else if (it.type === 'video' || it.type === 'gif') {
          const url = videoUrl(it);
          if (url) arr.push({ url, type: 'video' });
        }
      }
    } else {
      for (const ph of media.photos || []) if (ph && ph.url) arr.push({ url: ph.url, type: 'img' });
      for (const vi of media.videos || []) {
        const url = videoUrl(vi);
        if (url) arr.push({ url, type: 'video' });
      }
    }
  }
  if (!arr.length && obj && obj.card && obj.card.image && obj.card.image.url) {
    arr.push({ url: obj.card.image.url, type: 'img' });
  }
  return arr;
}

function needsEnrich(t) {
  if (!t || !t.url || !t.id) return false;
  if (t._fxVersion === VERSION && t._fxDone) return false;
  if (t.time && Date.parse(t.time) < Date.now() - SINCE_DAYS * 86400000) return false;
  if (!/status\/\d+/.test(t.url)) return false;
  return true;
}

async function fx(id) {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch('https://api.fxtwitter.com/status/' + id, { headers: UA });
      if (r.status === 404 || r.status === 410) return { notFound: true };
      if (!r.ok) { await sleep(1500); continue; }
      const j = await r.json();
      return j && j.tweet ? j.tweet : null;
    } catch (e) {
      await sleep(1500);
    }
  }
  return null;
}

let updated = 0;

async function processOne(t) {
  const id = tweetIdFromUrl(t.url);
  if (!id) return;
  const tw = await fx(id);
  if (!tw || tw.notFound) {
    t._fxFail = (Number(t._fxFail) || 0) + 1;
    if (t._fxFail >= MAX_FAILS || (tw && tw.notFound)) {
      t._fxDone = new Date().toISOString();
      t._fxVersion = VERSION;
    }
    return;
  }

  const q = tw.quote || null;
  let parent = q;
  if (!parent && t.kind === 'reply' && tw.replying_to_status) {
    const pr = await fx(String(tw.replying_to_status));
    if (pr && !pr.notFound) parent = pr;
  }

  const own = mediaOf(tw);
  const pmedia = parent ? mediaOf(parent) : [];
  let changed = false;

  // 自己的媒体：优先用 X 的稳定 URL。若自己没有媒体但父推文有（TG 预览图
  // 其实是父推文/引用视频的缩略图），清掉容易 404 的 Telegram 预览图。
  if (own.length) {
    t.media = own;
    changed = true;
  } else if (parent && pmedia.length) {
    t.media = [];
    changed = true;
  }

  if (parent) {
    const pa = parent.author || {};
    const handle = pa.screen_name || tw.replying_to || '';
    if (handle && !t.parent_handle) { t.parent_handle = handle; changed = true; }
    if (pa.name && !t.parent_author) { t.parent_author = pa.name; changed = true; }
    if (pa.avatar_url) { t.parent_avatar = pa.avatar_url; changed = true; }
    if (parent.text && !t.parent_text) { t.parent_text = parent.text; changed = true; }
    if (parent.url && !t.parent_url) { t.parent_url = parent.url; changed = true; }
    if (pmedia.length) { t.parent_media = pmedia; changed = true; }
  } else if (t.kind === 'retweet' && tw.author) {
    // 转推：t.url 就是原推，作者即被转推账号
    if (!t.parent_handle && tw.author.screen_name) { t.parent_handle = tw.author.screen_name; changed = true; }
    if (!t.parent_author && tw.author.name) { t.parent_author = tw.author.name; changed = true; }
    if (tw.author.avatar_url) { t.parent_avatar = tw.author.avatar_url; changed = true; }
  } else if (tw.replying_to) {
    if (!t.parent_handle) { t.parent_handle = tw.replying_to; changed = true; }
    if (!t.parent_author) { t.parent_author = tw.replying_to; changed = true; }
  }

  if (!Array.isArray(t.parent_media)) t.parent_media = [];
  t._fxDone = new Date().toISOString();
  t._fxVersion = VERSION;
  if (changed) updated++;
}

const store = existsSync(STORE_PATH) ? JSON.parse(readFileSync(STORE_PATH, 'utf8')) : {};
if (!store || typeof store !== 'object' || Array.isArray(store)) {
  console.error('tweet-store.json missing or invalid; skip');
  process.exit(0);
}
const cleaned = new Set();
for (const [key, t] of Object.entries(store)) {
  if (t && typeof t === 'object' && !t.id) t.id = key;
  // fetch_loop 会给 media 为空的旧条目回填 Telegram 预览图；已经补全过
  // 引用/回复媒体的条目，把这些会过期/重复的预览图去掉。
  if (t && Array.isArray(t.media) && Array.isArray(t.parent_media) && t.parent_media.length) {
    const media = t.media.filter((m) => m && !/telesco\.pe/i.test(String(m.url || '')));
    if (media.length !== t.media.length) {
      t.media = media;
      cleaned.add(t.id || key);
    }
  }
}

const candidates = Object.values(store)
  .filter((t) => t && typeof t === 'object' && needsEnrich(t))
  .sort((a, b) => {
    // 何一/赵长鹏（同一个 TG 频道）的条目缺数据最严重，先补；
    // 其次补"引用推文但自己没有任何配图"的条目（最可能缺引用卡片/视频）。
    const ap = a.person === 'elon' ? 1 : 0;
    const bp = b.person === 'elon' ? 1 : 0;
    if (ap !== bp) return ap - bp;
    const am = a.kind === 'quote' && !(a.media || []).length ? 1 : 0;
    const bm = b.kind === 'quote' && !(b.media || []).length ? 1 : 0;
    if (am !== bm) return bm - am;
    return Date.parse(b.time || 0) - Date.parse(a.time || 0);
  });

let budget = MAX_PER_RUN;
let cursor = 0;
let attempted = 0;

async function worker() {
  while (budget > 0 && cursor < candidates.length) {
    const t = candidates[cursor++];
    budget--;
    attempted++;
    try {
      await processOne(t);
    } catch (e) {
      t._fxFail = (Number(t._fxFail) || 0) + 1;
      if (t._fxFail >= MAX_FAILS) { t._fxDone = new Date().toISOString(); t._fxVersion = VERSION; }
    }
    await sleep(80);
  }
}
await Promise.all(Array.from({ length: Math.max(1, CONCURRENCY) }, worker));

writeFileSync(STORE_PATH, JSON.stringify(store), 'utf8');
console.log('attempted:', attempted, '| updated:', updated, '| remaining:', Math.max(0, candidates.length - cursor));

// 把本轮及历史补全字段写回 data/*.json
const touched = new Set();
for (const t of Object.values(store)) {
  if (t && t.id && (t._fxDone || cleaned.has(t.id))) touched.add(t.id);
}

for (const path of FILES) {
  if (!existsSync(path)) continue;
  let d;
  try { d = JSON.parse(readFileSync(path, 'utf8')); } catch { continue; }
  const tweets = d.tweets || [];
  let dirty = false;
  for (const tw of tweets) {
    const s = store[tw && tw.id];
    if (!s || !touched.has(tw.id)) continue;
    for (const k of ['parent_handle', 'parent_author', 'parent_avatar', 'parent_text', 'parent_media', 'parent_url', 'media', '_fxDone', '_fxFail', '_fxVersion']) {
      if (s[k] !== undefined) tw[k] = s[k];
    }
    dirty = true;
  }
  if (dirty) writeFileSync(path, JSON.stringify(d) + '\n', 'utf8');
}
