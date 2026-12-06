// scripts/gen-narrative.mjs — 生成 GMGN 风格的「今日链上叙事」标签
// 一天跑 5~6 次（由 gen-narrative.yml 定时触发），结果写 data/narrative-ai.json
// 复用仓库已有的 DEEPSEEK_API_KEY
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';

const OUT = 'data/narrative-ai.json';
const CHAIN_FILES = [
  ['BSC', 'data/trench-bsc.json', 'bsc'],
  ['Solana', 'data/trench-sol.json', 'sol'],
  ['Robinhood', 'data/trench-rb.json', 'rb'],
];

function load(p) {
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; }
}

function nowCST() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace('Z', '+08:00');
}

// 收集每链按成交量排序的代币（最多 15 个）
function collect() {
  const pool = [];
  for (const [label, file, key] of CHAIN_FILES) {
    const d = load(file);
    if (!d || !Array.isArray(d.tokens)) continue;
    const rows = d.tokens
      .filter((t) => t && t.symbol)
      .map((t) => ({
        chain: label,
        chainKey: key,
        symbol: String(t.symbol).replace(/^\$/, ''),
        name: t.name || '',
        narrative: t.narrative || '',
        vol: (Number(t.vol_1h) || 0) * 24,
        mcap: Number(t.market_cap) || 0,
        ca: t.ca || '',
        age: t.age_text || '',
      }))
      .sort((a, b) => b.vol - a.vol)
      .slice(0, 15);
    pool.push(...rows);
  }
  // 热门池补充（Dexscreener/Gecko）
  const tr = load('data/trending.json');
  if (tr && tr.chains) {
    for (const [ch, arr] of Object.entries(tr.chains)) {
      for (const x of (arr || []).slice(0, 10)) {
        if (!x || !x.symbol) continue;
        if (pool.some((p) => p.symbol.toUpperCase() === String(x.symbol).toUpperCase() && p.chain === ch)) continue;
        pool.push({
          chain: ch,
          chainKey: ch.toLowerCase().startsWith('bsc') ? 'bsc' : ch.toLowerCase().startsWith('sol') ? 'sol' : 'bsc',
          symbol: String(x.symbol).replace(/^\$/, ''),
          name: x.name || '',
          narrative: '',
          vol: Number(x.vol24) || 0,
          mcap: Number(x.mcap) || 0,
          ca: x.ca || '',
          age: '',
        });
      }
    }
  }
  return pool;
}

const PROMPT = `你是加密 Meme 市场编辑。下面是今天各链成交量最高的代币清单（已按热度排序）。

请归纳出 4~6 条「今日链上叙事」，要求：

1. 每条有一个 4~10 字的中文标签，要有传播感（例如："中文土狗集体狂欢"、"量子抗性Meme爆发"、"灭霸系中文军团"），不要用"动物Meme"这种平淡分类。
2. 标签必须能从下面清单里的代币名/符号/标签找到依据，不要凭空编造未出现过的项目。
3. 每条给一句 20~45 字的说明，讲清"在玩什么、为什么火"。
4. 每条选 2~3 个代表代币（只能从清单里挑，用符号原文）。
5. 按热度从高到低排序。

代币清单（格式：链|符号|名称|已有标签|24h量|上线时间）：
{LIST}

只输出 JSON，不要 markdown 代码块，结构如下：
{"narratives":[{"name":"4~10字标签","desc":"一句话说明","tokens":["符号1","符号2"]}]}`;

async function main() {
  const key = (process.env.DEEPSEEK_API_KEY || '').trim();
  if (!key) { console.log('no DEEPSEEK_API_KEY, skip'); return; }

  const pool = collect();
  if (!pool.length) { console.log('no tokens, skip'); return; }

  pool.sort((a, b) => b.vol - a.vol);
  const top = pool.slice(0, 45);
  const list = top
    .map((t) => `${t.chain}|${t.symbol}|${t.name}|${t.narrative}|${Math.round(t.vol / 1000)}K|${t.age}`)
    .join('\n');

  const body = JSON.stringify({
    model: 'deepseek-chat',
    messages: [{ role: 'user', content: PROMPT.replace('{LIST}', list) }],
    temperature: 0.7,
    max_tokens: 1200,
  });

  const res = await fetch('https://api.deepseek.com/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
    body,
  });
  if (!res.ok) {
    console.log('llm http', res.status);
    process.exit(1);
  }
  const j = await res.json();
  let txt = (j.choices && j.choices[0].message.content || '').trim();
  if (txt.startsWith('```')) txt = txt.replace(/^```(json)?/, '').replace(/```$/, '').trim();

  let data;
  try { data = JSON.parse(txt); } catch (e) {
    console.log('json parse fail:', txt.slice(0, 200));
    process.exit(1);
  }

  // 把符号映射回合约地址
  const bySym = {};
  for (const t of pool) {
    const k = t.symbol.toUpperCase();
    if (!bySym[k]) bySym[k] = t;
  }
  const narratives = (data.narratives || []).slice(0, 8).map((n) => ({
    name: String(n.name || '').trim(),
    desc: String(n.desc || '').trim(),
    tokens: (n.tokens || []).slice(0, 3).map((s) => {
      const sym = String(s).replace(/^\$/, '').toUpperCase();
      const t = bySym[sym];
      return {
        symbol: t ? t.symbol : sym,
        chain: t ? t.chainKey : '',
        ca: t ? t.ca : '',
      };
    }),
  })).filter((n) => n.name);

  const payload = { updated_at: nowCST(), model: 'deepseek-chat', narratives };
  mkdirSync('data', { recursive: true });
  writeFileSync(OUT, JSON.stringify(payload, null, 1) + '\n', 'utf8');
  console.log('written', OUT, '| narratives:', narratives.length);
}

main().catch((e) => { console.error('fail', e.message); process.exit(1); });
