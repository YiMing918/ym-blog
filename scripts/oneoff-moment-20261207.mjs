// oneoff-moment-20261207.mjs — 说说错数定点修复一次性脚本（2026-12-07）
// 目标：2026-11-14「TVBox 管线」说说中「40 解析」→「23 解析」，其余一字不动。
// MODE=dryrun：只读——列全表、导 moments 表结构、定位目标行、全局断言「40 解析」出现次数。
// MODE=apply ：内存断言全过后才回写（content 及存在的渲染列）+ 存修订记录（若有 moment_revisions 表）。
import { writeFileSync, mkdirSync } from 'node:fs';

const MODE = process.env.MODE || 'dryrun';
const ACCT = process.env.CLOUDFLARE_ACCOUNT_ID;
const D1DB = process.env.D1_DATABASE_ID;
const D1TOK = process.env.CLOUDFLARE_API_TOKEN;

mkdirSync('out', { recursive: true });
const log = (...a) => console.log(...a);

async function d1(sql, params = []) {
  const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCT}/d1/database/${D1DB}/query`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${D1TOK}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sql, params }),
  });
  const j = await r.json();
  if (!j.success) throw new Error('D1 error: ' + JSON.stringify(j.errors));
  return j.result[0];
}

const FROM = '40 解析';
const TO = '23 解析';
const dump = {};

// 全库表清单
const tables = await d1("SELECT name, sql FROM sqlite_master WHERE type='table' ORDER BY name");
dump.tables = tables.results.map(t => t.name);
log('tables:', dump.tables.join(', '));

// moments 表结构
const info = await d1("PRAGMA table_info(moments)");
dump.moments_columns = info.results;
const cols = info.results.map(c => c.name);
log('moments columns:', cols.join(', '));

// 定位目标行：含「219 站」的那条
const hit = await d1("SELECT * FROM moments WHERE content LIKE '%219 站%'");
dump.hits_219 = hit.results;
log('含「219 站」的说说条数:', hit.results.length);
for (const row of hit.results) log('hit id=', row.id, 'created_at=', row.created_at, 'content=', JSON.stringify(row.content));

// 全表断言：「40 解析」出现总次数（按行统计 + 按出现次数统计）
const all = await d1("SELECT id, content FROM moments");
let occ = 0, rowsWith = [];
for (const r of all.results) {
  const c = (r.content || '').split(FROM).length - 1;
  if (c > 0) { occ += c; rowsWith.push({ id: r.id, count: c }); }
}
dump.from_occurrences = { total: occ, rows: rowsWith };
log(`「${FROM}」全表出现 ${occ} 次，分布:`, JSON.stringify(rowsWith));

// 是否有 moment_revisions 表
dump.has_moment_revisions = dump.tables.includes('moment_revisions');
if (dump.has_moment_revisions) {
  const ri = await d1("PRAGMA table_info(moment_revisions)");
  dump.moment_revisions_columns = ri.results;
  log('moment_revisions columns:', ri.results.map(c => c.name).join(', '));
}

const pri = await d1("PRAGMA table_info(post_revisions)");
dump.post_revisions_columns = pri.results;
log('post_revisions columns:', pri.results.map(c => c.name).join(', '));

writeFileSync('out/dryrun.json', JSON.stringify(dump, null, 1));

if (MODE === 'dryrun') { log('dryrun 完成（只读，未写库）'); process.exit(0); }

// ---------- apply ----------
if (hit.results.length !== 1) throw new Error(`目标说说定位失败：含「219 站」共 ${hit.results.length} 条 — 中止，未写库`);
const row = hit.results[0];
const cnt = row.content.split(FROM).length - 1;
if (cnt !== 1 || occ !== 1) throw new Error(`断言失败：目标行内 ${cnt} 处、全表共 ${occ} 处 — 中止，未写库`);
const newContent = row.content.split(FROM).join(TO);
const nowSec = Math.floor(Date.now() / 1000);

// 按后台同口径回写：content 必改；rendered_html 若存在且含错数则同步替换；updated_at 若存在则刷新
const sets = ['content = ?'];
const params = [newContent];
if (cols.includes('rendered_html') && row.rendered_html && row.rendered_html.includes(FROM)) {
  sets.push('rendered_html = ?');
  params.push(row.rendered_html.split(FROM).join(TO));
}
if (cols.includes('updated_at')) { sets.push('updated_at = ?'); params.push(nowSec); }
params.push(row.id);
await d1(`UPDATE moments SET ${sets.join(', ')} WHERE id = ?`, params);
log(`moment ${row.id} 已回写: ${sets.join(', ')}`);

// 存修订记录（与文章修订同口径）
if (dump.has_moment_revisions) {
  const rc = dump.moment_revisions_columns.map(c => c.name);
  const ins = { moment_id: row.id, content: newContent, note: '全量检查批量修订 2026-12-07（说说错数：40 解析→23 解析）', created_at: nowSec };
  if (rc.includes('title') && 'title' in row) ins.title = row.title;
  const keys = Object.keys(ins).filter(k => rc.includes(k));
  await d1(`INSERT INTO moment_revisions (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`, keys.map(k => ins[k]));
  log('修订记录已存入 moment_revisions');
} else {
  await d1('CREATE TABLE IF NOT EXISTS moment_revisions (id INTEGER PRIMARY KEY AUTOINCREMENT, moment_id INTEGER NOT NULL, content TEXT, note TEXT, created_at INTEGER)');
  await d1('INSERT INTO moment_revisions (moment_id, content, note, created_at) VALUES (?, ?, ?, ?)',
    [row.id, newContent, '全量检查批量修订 2026-12-07（说说错数：40 解析→23 解析）', nowSec]);
  log('无 moment_revisions 表，已按 post_revisions 同口径新建并存修订记录');
}

// 回读复验（数据层）
const back = await d1('SELECT * FROM moments WHERE id = ?', [row.id]);
const brow = back.results[0];
const okContent = brow.content === newContent && !brow.content.includes(FROM) && brow.content.includes(TO);
log('回读复验:', okContent ? 'OK' : 'FAIL', JSON.stringify(brow.content));
writeFileSync('out/apply-result.json', JSON.stringify({ id: row.id, before: row.content, after: brow.content, ok: okContent }, null, 1));
if (!okContent) throw new Error('回读复验失败');
log('apply 完成');
