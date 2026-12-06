// scripts/fetch-tg-digest.mjs — 抓取 TG 频道「技术瓜-CZ&HEYI」的「Binance 频道摘要」原文
// 通过既有 Cloudflare Worker 代理 t.me（与推文抓取同一条链路）
// 输出 data/tg-digest.json
import { writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';

const WORKER = 'https://snowy-mud-3037.rj982946925.workers.dev/?u=';
const CHANNEL = 'TechMelonCzHeyi';
const OUT = 'data/tg-digest.json';
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15';

function decode(s) {
  return s
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'");
}

function cleanLine(s) {
  return s.replace(/\s+/g, ' ').trim();
}

async function main() {
  const url = WORKER + encodeURIComponent('https://t.me/s/' + CHANNEL);
  const r = await fetch(url, { headers: { 'user-agent': UA } });
  if (!r.ok) throw new Error('http ' + r.status);
  const html = await r.text();

  const blocks = html.split('tgme_widget_message_wrap');

  // 从新到旧找「完整摘要」（排除 pinned« 的引用摘要）
  let best = null;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (!b.includes('Binance 频道摘要')) continue;
    if (b.includes('pinned «')) continue;               // 置顶引用，不是正文
    if (!/共\s*\d+\s*条推文/.test(decode(b))) continue;  // 必须有「共N条推文」
    best = b;
    break;
  }
  if (!best) throw new Error('digest message not found');

  const dt = (best.match(/datetime="([^"]+)"/) || [])[1] || '';
  const text = decode(best);
  const lines = text.split('\n').map(cleanLine).filter(Boolean);

  // 去掉频道名等噪音，保留从「🧾」开始的内容
  let start = lines.findIndex((l) => l.includes('Binance 频道摘要'));
  if (start < 0) start = 0;
  let body = lines.slice(start);
  // 去掉尾部噪音：浏览量、时间、未闭合标签
  const cut = body.findIndex((l) => /^\d+\s*views?/i.test(l) || /<div|js-widget|tgme_/i.test(l));
  if (cut > 0) body = body.slice(0, cut);

  // 提取「查看原文」链接（按出现顺序）
  const linkRe = /<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const links = [];
  let m;
  while ((m = linkRe.exec(best)) !== null) {
    const href = m[1];
    const label = cleanLine(decode(m[2]));
    if (!href || href.startsWith('https://t.me/TechMelonCzHeyi/')) continue;
    if (!label) continue;
    links.push({ label, url: href });
  }

  // 只保留外部链接（排除频道自身）
  const extLinks = links.filter(function (x) {
    return !/^https:\/\/t\.me\//i.test(x.url);
  });
  // 「回看」段落里每行形如「量子讨论 查看原文」，用它做标签
  const lookIdx = body.findIndex(function (l) { return l.indexOf('🔗') === 0; });
  let labels = [];
  if (lookIdx >= 0) {
    labels = body.slice(lookIdx + 1)
      .map(function (l) { return l.replace(/\s*查看原文\s*$/, '').trim(); })
      .filter(Boolean);
  }
  const pairedLinks = extLinks.slice(0, labels.length || extLinks.length).map(function (x, i) {
    return { label: labels[i] || x.label, url: x.url };
  });

  const range = (body.find((l) => /共\s*\d+\s*条推文/.test(l)) || '').replace(/^[\s·•]+/, '');
  const total = Number((range.match(/共\s*(\d+)\s*条/) || [])[1] || 0);

  const payload = {
    updated_at: new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace('Z', '+08:00'),
    channel: CHANNEL,
    message_time: dt,
    range,
    total,
    lines: body,
    links: pairedLinks.slice(0, 8),
  };

  mkdirSync('data', { recursive: true });
  // 内容没变就不要重写（避免无意义提交）
  if (existsSync(OUT)) {
    try {
      const old = JSON.parse(readFileSync(OUT, 'utf8'));
      if (old.message_time === payload.message_time && JSON.stringify(old.lines) === JSON.stringify(payload.lines)) {
        console.log('unchanged, skip');
        return;
      }
    } catch {}
  }
  writeFileSync(OUT, JSON.stringify(payload, null, 1) + '\n', 'utf8');
  console.log('written', OUT, '| lines:', body.length, '| links:', links.length);
}

main().catch((e) => {
  console.error('fail:', e.message);
  process.exit(1);
});
