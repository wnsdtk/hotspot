// enrich-tweets.mjs — 用 fxtwitter 补全回复/引用对象的账号、头像、配图
// 结果同时写回 tweet-store.json，否则下一轮 fetch_loop 会从 store 重建
// tweets-history.json，把补全的字段冲掉。
// 每条推文只尝试有限次数（_fxDone），避免在"本来就没有配图"的推文上
// 反复消耗配额、导致后面的推文永远轮不到。
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const STORE_PATH = 'tweet-store.json';
const FILES = ['data/tweets-history.json', 'data/tweets.json'];
const SINCE_DAYS = 8; // 历史保留 7 天
const UA = { accept: 'application/json', 'user-agent': 'Mozilla/5.0 hotspot-bot' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_PER_RUN = Number(process.env.FX_MAX) || 40;
const MAX_FAILS = 3;

export function tweetIdFromUrl(u) {
  const m = String(u || '').match(/status\/(\d+)/);
  return m ? m[1] : '';
}

// 一条推文自带的媒体 / 链接卡片大图
function mediaOf(obj) {
  const arr = [];
  const media = obj && obj.media;
  if (media) {
    for (const ph of media.photos || []) if (ph && ph.url) arr.push({ url: ph.url, type: 'img' });
    for (const vi of media.videos || []) {
      if (!vi) continue;
      const url = vi.url || (Array.isArray(vi.variants) && vi.variants[0] && vi.variants[0].url);
      if (url) arr.push({ url, type: 'video' });
    }
  }
  if (!arr.length && obj && obj.card && obj.card.image && obj.card.image.url) {
    arr.push({ url: obj.card.image.url, type: 'img' });
  }
  return arr;
}

function needsEnrich(t) {
  if (!t || !t.url || !t.id) return false;
  if (t._fxDone) return false;
  if (SINCE_DAYS && t.time && Date.parse(t.time) < Date.now() - SINCE_DAYS * 86400000) return false;
  if (!/status\/\d+/.test(t.url)) return false;
  if (!['quote', 'reply', 'retweet'].includes(t.kind)) return false;
  if (!t.parent_handle) return true;
  if (!t.parent_avatar) return true;
  if (t.parent_media === undefined) return true;
  return false;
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

function uniqueMedia(list) {
  const seen = new Set();
  const out = [];
  for (const m of list || []) {
    if (!m || !m.url || seen.has(m.url)) continue;
    seen.add(m.url);
    out.push(m);
  }
  return out;
}

let budget = MAX_PER_RUN;
let updated = 0;
let attempted = 0;

const store = existsSync(STORE_PATH) ? JSON.parse(readFileSync(STORE_PATH, 'utf8')) : {};
if (!store || typeof store !== 'object' || Array.isArray(store)) {
  console.error('tweet-store.json missing or invalid; skip');
  process.exit(0);
}

for (const [key, t] of Object.entries(store)) {
  if (t && typeof t === 'object' && !t.id) t.id = key;
}

// 新推文优先：用户正在看的最近推文先补全
const candidates = Object.values(store)
  .filter((t) => t && typeof t === 'object' && needsEnrich(t))
  .sort((a, b) => {
    // 先处理"引用推文但自己没有任何配图"的条目（这类最可能缺引用卡片图）
    const am = a.kind === 'quote' && !(a.media || []).length ? 1 : 0;
    const bm = b.kind === 'quote' && !(b.media || []).length ? 1 : 0;
    if (am !== bm) return bm - am;
    return Date.parse(b.time || 0) - Date.parse(a.time || 0);
  });

for (const t of candidates) {
  if (budget <= 0) break;
  const id = tweetIdFromUrl(t.url);
  if (!id) continue;
  budget--;
  attempted++;
  const tw = await fx(id);
  await sleep(220);

  if (!tw) {
    t._fxFail = (Number(t._fxFail) || 0) + 1;
    if (t._fxFail >= MAX_FAILS) t._fxDone = new Date().toISOString();
    continue;
  }

  let changed = false;
  const q = tw.quote || null;

  if (q) {
    if (!t.parent_handle && q.author && q.author.screen_name) {
      t.parent_handle = q.author.screen_name;
      changed = true;
    }
    if (!t.parent_author && q.author && q.author.name) {
      t.parent_author = q.author.name;
      changed = true;
    }
    if (!t.parent_avatar && q.author && q.author.avatar_url) {
      t.parent_avatar = q.author.avatar_url;
      changed = true;
    }
    if (!t.parent_text && q.text) {
      t.parent_text = q.text;
      changed = true;
    }
    const qmedia = mediaOf(q);
    if (qmedia.length) {
      const merged = uniqueMedia([...(t.parent_media || []), ...qmedia]);
      if (merged.length !== (t.parent_media || []).length) {
        t.parent_media = merged;
        changed = true;
      }
    }
    if (q.url && !t.parent_url) {
      t.parent_url = q.url;
      changed = true;
    }
  } else if (t.kind === 'retweet' && tw.author) {
    // 转推：t.url 就是原推，作者即被转推账号
    if (!t.parent_handle && tw.author.screen_name) {
      t.parent_handle = tw.author.screen_name;
      changed = true;
    }
    if (!t.parent_author && tw.author.name) {
      t.parent_author = tw.author.name;
      changed = true;
    }
    if (!t.parent_avatar && tw.author.avatar_url) {
      t.parent_avatar = tw.author.avatar_url;
      changed = true;
    }
  } else if (tw.replying_to) {
    if (!t.parent_handle) {
      t.parent_handle = tw.replying_to;
      changed = true;
    }
    if (!t.parent_author) {
      t.parent_author = tw.replying_to;
      changed = true;
    }
  }

  // 自己这条推文的配图缺失时也补上（含链接卡片大图）
  if (!Array.isArray(t.media) || !t.media.length) {
    const own = mediaOf(tw);
    if (own.length) {
      t.media = uniqueMedia([...(t.media || []), ...own]);
      changed = true;
    }
  }

  // 明确写成数组，避免 needsEnrich 因为一直是 undefined 而重复请求
  if (t.parent_media === undefined) t.parent_media = [];
  t._fxDone = new Date().toISOString();
  if (changed) updated++;
}

writeFileSync(STORE_PATH, JSON.stringify(store), 'utf8');
console.log('attempted:', attempted, '| updated:', updated, '| remaining budget:', budget);

// 本轮的补全结果立刻写回 data/*.json（下一轮 fetch_loop 重建时 store 里也有）
const touched = new Set();
for (const t of Object.values(store)) if (t && t.id && t._fxDone) touched.add(t.id);

for (const path of FILES) {
  if (!existsSync(path)) continue;
  let d;
  try { d = JSON.parse(readFileSync(path, 'utf8')); } catch { continue; }
  const tweets = d.tweets || [];
  let dirty = false;
  for (const tw of tweets) {
    const s = store[tw && tw.id];
    if (!s || !touched.has(tw.id)) continue;
    for (const k of ['parent_handle', 'parent_author', 'parent_avatar', 'parent_text', 'parent_media', 'parent_url', 'media', '_fxDone', '_fxFail']) {
      if (s[k] !== undefined) tw[k] = s[k];
    }
    dirty = true;
  }
  if (dirty) writeFileSync(path, JSON.stringify(d) + '\n', 'utf8');
}
