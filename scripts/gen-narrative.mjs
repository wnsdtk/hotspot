// scripts/gen-narrative.mjs — DeepSeek 生成 GMGN 风格「今日链上叙事」
// 一天 6 次（gen-narrative.yml 定时），写 data/narrative-ai.json
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const OUT = 'data/narrative-ai.json';
const CHAIN_FILES = [['BSC','data/trench-bsc.json','bsc'],['Solana','data/trench-sol.json','sol'],['Robinhood','data/trench-rb.json','rb']];
const MAX_DAYS = 2;

const load = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; } };
const nowCST = () => new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace('Z', '+08:00');

function ageMin(text) {
  const m = String(text || '').match(/(\d+)\s*(分钟|小时|天|周)/);
  if (!m) return 1e9;
  const n = Number(m[1]);
  return n * ({ 分钟:1, 小时:60, 天:1440, 周:10080 }[m[2]] || 1e9);
}

function collect() {
  const pool = [], seen = {};
  const push = (o) => {
    const k = (o.symbol || '').toUpperCase() + '|' + o.chain;
    if (!o.symbol || seen[k]) return;
    seen[k] = 1; pool.push(o);
  };
  for (const [label, file, key] of CHAIN_FILES) {
    const d = load(file);
    if (!d || !Array.isArray(d.tokens)) continue;
    for (const t of d.tokens) {
      if (!t || !t.symbol) continue;
      if (ageMin(t.age_text) > MAX_DAYS * 1440) continue;
      push({ chain: label, chainKey: key, symbol: String(t.symbol).replace(/^\$/,''), name: t.name || '',
             vol: (Number(t.vol_1h) || 0) * 24, ca: t.ca || '', age: t.age_text || '' });
    }
  }
  const tr = load('data/trending.json');
  if (tr && tr.chains) {
    const now = Date.now();
    for (const [ch, arr] of Object.entries(tr.chains)) {
      for (const x of (arr || [])) {
        if (!x || !x.symbol) continue;
        const created = Number(x.created);
        if (!created || isNaN(created) || now - created > MAX_DAYS * 86400000) continue;
        push({ chain: ch, chainKey: ch.toLowerCase().startsWith('sol') ? 'sol' : 'bsc',
               symbol: String(x.symbol).replace(/^\$/,''), name: x.name || '',
               vol: Number(x.vol24) || 0, ca: x.ca || '', age: Math.round((now - created) / 60000) + '分钟' });
      }
    }
  }
  return pool.sort((a, b) => b.vol - a.vol);
}

const PROMPT = `你是中文加密社区编辑，写"今天链上在玩什么"。

下面是最近 2 天内上线的新币（已按成交量排序）。

请归纳 4~6 条今日叙事，规则：

1. 标签 6~10 个汉字，要像社交平台的话题标签，允许抽象主题，不要只复述币名。
   参考风格：《量子安全新风潮》《比特币猫咪狂欢》《BSC妖星强势登陆》《亚洲叙事觉醒潮》《正义叙事再度点火》
2. 优先归纳"题材 / 情绪 / 群落"，币只作为例证。
3. 动词优先用：强势登陆 / 席卷 / 狂欢 / 觉醒潮 / 新风潮 / 接力 / 点火 / 抢跑。
4. 每条配 20~40 字说明：什么题材、资金怎么动。
5. 每条挑 2~3 个代表币（用清单里的符号原文）。
6. 按热度排序。

清单（链|符号|名称|24h量USD|上线）：
{LIST}

只输出 JSON：{"narratives":[{"name":"6~10字标签","desc":"说明","tokens":["符号1","符号2"]}]}`;


async function main() {
  const key = (process.env.DEEPSEEK_API_KEY || '').trim();
  if (!key) { console.log('no key'); return; }
  const pool = collect();
  if (!pool.length) { console.log('no new tokens'); return; }
  const top = pool.slice(0, 45);
  const list = top.map(t => `${t.chain}|${t.symbol}|${t.name}|${Math.round(t.vol/1000)}K|${t.age}`).join('\n');

  const res = await fetch('https://api.deepseek.com/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-chat',
      messages: [{ role: 'user', content: PROMPT.replace('{LIST}', list) }],
      temperature: 0.7, max_tokens: 1200,
    }),
  });
  if (!res.ok) { console.log('llm http', res.status); process.exit(1); }
  const j = await res.json();
  let txt = ((j.choices && j.choices[0].message.content) || '').trim();
  if (txt.startsWith('```')) txt = txt.replace(/^```(json)?/, '').replace(/```$/, '').trim();

  let data;
  try { data = JSON.parse(txt); }
  catch { console.log('parse fail', txt.slice(0, 200)); process.exit(1); }

  const bySym = {};
  for (const t of pool) { const k = t.symbol.toUpperCase(); if (!bySym[k]) bySym[k] = t; }

  const narratives = (data.narratives || []).slice(0, 8).map(n => ({
    name: String(n.name || '').trim(),
    desc: String(n.desc || '').trim(),
    tokens: (n.tokens || []).slice(0, 3).map(s => {
      const sym = String(s).replace(/^\$/, '').toUpperCase();
      const t = bySym[sym];
      return { symbol: t ? t.symbol : sym, chain: t ? t.chainKey : '', ca: t ? t.ca : '' };
    }),
  })).filter(n => n.name);

  mkdirSync('data', { recursive: true });
  writeFileSync(OUT, JSON.stringify({ updated_at: nowCST(), model: 'deepseek-chat', narratives }, null, 1) + '\n', 'utf8');
  console.log('written', OUT, '| narratives:', narratives.length);
}

main().catch(e => { console.error('fail', e.message); process.exit(1); });
