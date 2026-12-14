// enrich-tweets.mjs — 用 fxtwitter 补全回复/引用对象的账号、头像、配图
// 每次最多处理 25 条缺数据的推文，逐轮补齐
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const FILES = ['data/tweets-history.json', 'data/tweets.json'];
const SINCE_DAYS = 5;
const UA = { accept: 'application/json', 'user-agent': 'Mozilla/5.0 hotspot-bot' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_PER_RUN = 30;

export function tweetIdFromUrl(u) {
  const m = String(u || '').match(/status\/(\d+)/);
  return m ? m[1] : '';
}

function needsEnrich(t) {
  if (!t || !t.url) return false;
  if (SINCE_DAYS && t.time && Date.parse(t.time) < Date.now() - SINCE_DAYS*86400000) return false;
  if (!/status\/\d+/.test(t.url)) return false;
  if (t.kind !== 'quote' && t.kind !== 'reply' && t.kind !== 'retweet') return false;
  if (!t.parent_handle) return true;
  if (!t.parent_avatar) return true;
  if (!t.parent_media) return true;
  return false;
}

async function fx(id) {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch('https://api.fxtwitter.com/status/' + id, { headers: UA });
      if (!r.ok) return null;
      const j = await r.json();
      return j && j.tweet ? j.tweet : null;
    } catch (e) { await sleep(1500); }
  }
  return null;
}

let budget = MAX_PER_RUN;
let updated = 0;

for (const path of FILES) {
  if (!existsSync(path)) continue;
  let d;
  try { d = JSON.parse(readFileSync(path, 'utf8')); } catch { continue; }
  const tweets = d.tweets || [];
  for (const t of tweets) {
    if (budget <= 0) break;
    if (!needsEnrich(t)) continue;
    const id = tweetIdFromUrl(t.url);
    if (!id) continue;
    budget--;
    const tw = await fx(id);
    await sleep(220);
    if (!tw) continue;
    const q = tw.quote || null;
    if (q) {
      if (!t.parent_handle && q.author && q.author.screen_name) t.parent_handle = q.author.screen_name;
      if (!t.parent_author && q.author && q.author.name) t.parent_author = q.author.name;
      if (!t.parent_avatar && q.author && q.author.avatar_url) t.parent_avatar = q.author.avatar_url;
      if (!t.parent_text && q.text) t.parent_text = q.text;
      if (!t.parent_media) {
        const media = q.media || null;
        const arr = [];
        if (media) {
          for (const ph of media.photos || []) if (ph && ph.url) arr.push({ url: ph.url, type: 'img' });
          for (const vi of media.videos || []) if (vi && vi.url) arr.push({ url: vi.url, type: 'video' });
        }
        if (arr.length) { t.parent_media = arr; t.parent_url = q.url || t.parent_url || ''; }
      }
      if (q.author && q.author.screen_name && !t.parent_url) t.parent_url = 'https://x.com/' + q.author.screen_name;
      updated++;
    } else if (tw.replying_to && tw.author) {
      // 回复对象
      if (!t.parent_handle) t.parent_handle = tw.replying_to;
      if (!t.parent_avatar && tw.author.avatar_url) t.parent_avatar = '';
      if (!t.parent_author) t.parent_author = tw.replying_to;
      updated++;
    }
  }
  writeFileSync(path, JSON.stringify(d) + '\n', 'utf8');
}
console.log('enriched tweets:', updated, '| remaining budget:', budget);
