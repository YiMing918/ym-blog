// 一次性隐私修正：把指定文章正文里写明的主号根域名泛化（方案A）。
// 旧域名用字符码拼装，不以明文进公开仓库。
const domain = String.fromCharCode(48,50,53,57,50,49,46,120,121,122);
const oldPhrase = '统一换成 ' + domain + ' 域名';
const newPhrase = '统一换成同一个域名';
const slug = 'ym-dash-guide';
const { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCT, D1_DATABASE_ID: DBID } = process.env;
if (!TOKEN || !ACCT || !DBID) { console.error('缺 Secret'); process.exit(1); }
const API = `https://api.cloudflare.com/client/v4/accounts/${ACCT}/d1/database/${DBID}/query`;
async function q(sql, params = []) {
  const r = await fetch(API, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ sql, params }) });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j || j.success !== true) throw new Error(`D1 失败 HTTP ${r.status}: ${JSON.stringify(j?.errors || j).slice(0,300)}`);
  return j.result[0];
}
const before = await q('SELECT id, (length(content_md)-length(replace(content_md,?,?)))/length(?) AS hits FROM posts WHERE slug=?', [oldPhrase, '', oldPhrase, slug]);
console.log('before rows', JSON.stringify(before.results));
if (before.results.length !== 1) throw new Error('文章行数不是1，终止');
if (Number(before.results[0].hits) === 0) { console.log('正文已无旧句，无需改'); process.exit(0); }
const upd = await q('UPDATE posts SET content_md=replace(content_md,?,?), rendered_html=replace(rendered_html,?,?), excerpt=replace(excerpt,?,?), updated_at=CAST(strftime(\'%s\',\'now\') AS INTEGER) WHERE slug=?', [oldPhrase,newPhrase,oldPhrase,newPhrase,oldPhrase,newPhrase,slug]);
console.log('posts changes', upd.meta?.changes);
await q('UPDATE post_revisions SET content_md=replace(content_md,?,?) WHERE post_id=(SELECT id FROM posts WHERE slug=?)', [oldPhrase,newPhrase,slug]).catch(e=>console.log('revisions skip', e.message));
await q('UPDATE autosaves SET content_md=replace(content_md,?,?) WHERE post_id=(SELECT id FROM posts WHERE slug=?)', [oldPhrase,newPhrase,slug]).catch(e=>console.log('autosaves skip', e.message));
const after = await q('SELECT (length(content_md)-length(replace(content_md,?,?)))/length(?) AS md_hits, (length(rendered_html)-length(replace(rendered_html,?,?)))/length(?) AS html_hits, instr(content_md,?) AS new_pos FROM posts WHERE slug=?', [domain,'',domain,domain,'',domain,newPhrase,slug]);
console.log('after', JSON.stringify(after.results));
if (Number(after.results[0].md_hits) !== 0 || Number(after.results[0].html_hits) !== 0 || Number(after.results[0].new_pos) === 0) throw new Error('回读未清零');
console.log('OK');
