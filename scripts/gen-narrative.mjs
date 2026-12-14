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
             vol: (Number(t.vol_1h) || 0) * 24, ca: t.ca || '', age: t.age_text || '',
             icon: t.icon || '', mcap: Number(t.market_cap) || 0 });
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
               vol: Number(x.vol24) || 0, ca: x.ca || '', age: Math.round((now - created) / 60000) + '分钟',
               icon: x.icon || '', mcap: Number(x.mcap) || 0 });
      }
    }
  }
  return pool.sort((a, b) => b.vol - a.vol);
}

const PROMPT = `你是中文加密社区编辑，写"今天链上在玩什么"。

下面是最近 2 天内上线的新币（按成交量排序）。

输出 4~6 条叙事。要求：

1. 标签 8~14 个汉字，长度按内容需要来，不必刻意求短。
2. 每条选择不同的切入角度，避免每条都是同一个套路。可选角度举例：
   - 题材派：AI 代理、游戏链游、RWA、动物系
   - 情绪派：狂欢、围猎、恐慌、FOMO
   - 资金派：批量点火、抢跑、接力、抱团
   - 事件派：名人账户、项目方动作、上所/上线
   - 群落派：中文盘、BSC 羊群、Solana 早鸟
3. 句式要多样：可以是"主题+动作"，也可以是"现象+结果"，不要所有标签都套用同一种结构，也不要在每条里重复"叙事"两个字。
4. 每条配 20~40 字说明：在玩什么、为什么、资金怎么动。
5. 每条挑 2~3 个代表币（用清单里的符号原文）。
6. 按热度从高到低排序。

清单（链|符号|名称|24h量USD|上线）：
{LIST}

只输出 JSON：{"narratives":[{"name":"标签","desc":"说明","tokens":["符号1","符号2"]}]}`;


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
      return { symbol: t ? t.symbol : sym, chain: t ? t.chainKey : '', ca: t ? t.ca : '',
               icon: t ? (t.icon || '') : '', mcap: t ? (t.mcap || 0) : 0 };
    }),
  })).filter(n => n.name);

  mkdirSync('data', { recursive: true });
  writeFileSync(OUT, JSON.stringify({ updated_at: nowCST(), model: 'deepseek-chat', narratives }, null, 1) + '\n', 'utf8');
  console.log('written', OUT, '| narratives:', narratives.length);
}

main().catch(e => { console.error('fail', e.message); process.exit(1); });
