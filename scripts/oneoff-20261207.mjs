// oneoff-20261207.mjs — 全量检查批量修复一次性脚本（2026-12-07）
// MODE=dryrun：只读导出 + 渲染一致性校验 + R2 清单。
// MODE=apply ：博客正文定点替换（断言次数→重渲染→回写→存修订）；R2 全部错标对象 CopyObject 改 Content-Type 并逐个 HEAD 复核。
import { createHash, createHmac } from 'node:crypto';
import { writeFileSync, mkdirSync } from 'node:fs';
import { renderMarkdown, excerptOf, wordCountOf } from '../functions/_lib/render.js';

const MODE = process.env.MODE || 'dryrun';
const ACCT = process.env.CLOUDFLARE_ACCOUNT_ID;
const D1DB = process.env.D1_DATABASE_ID;
const D1TOK = process.env.CLOUDFLARE_API_TOKEN;
const R2EP = (process.env.R2_S3_ENDPOINT || '').replace(/\/$/, '');
const R2AK = process.env.R2_ACCESS_KEY_ID;
const R2SK = process.env.R2_SECRET_ACCESS_KEY;
const R2BUCKET = 'ym-blog-media';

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

const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const hmac = (k, s) => createHmac('sha256', k).update(s).digest();
function signKey(date) {
  const kDate = hmac('AWS4' + R2SK, date);
  const kRegion = hmac(kDate, 'auto');
  const kService = hmac(kRegion, 's3');
  return hmac(kService, 'aws4_request');
}
async function s3(method, key, query = {}, extraHeaders = {}) {
  const host = new URL(R2EP).host;
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = amzDate.slice(0, 8);
  const path = key ? `/${R2BUCKET}/${key.split('/').map(encodeURIComponent).join('/')}` : `/${R2BUCKET}`;
  const qs = Object.entries(query).sort().map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
  const headers = { host, 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD', 'x-amz-date': amzDate, ...extraHeaders };
  const signedHeaders = Object.keys(headers).sort().join(';');
  const canonHeaders = Object.keys(headers).sort().map((k) => `${k}:${headers[k]}\n`).join('');
  const canon = [method, path, qs, canonHeaders, signedHeaders, 'UNSIGNED-PAYLOAD'].join('\n');
  const scope = `${date}/auto/s3/aws4_request`;
  const sts = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canon)].join('\n');
  const sig = createHmac('sha256', signKey(date)).update(sts).digest('hex');
  const url = `${R2EP}${path}${qs ? '?' + qs : ''}`;
  return fetch(url, { method, headers: { ...headers, Authorization: `AWS4-HMAC-SHA256 Credential=${R2AK}/${scope}, SignedHeaders=${signedHeaders}, Signature=${sig}` } });
}
async function listAll() {
  const keys = [];
  let token = '';
  do {
    const q = { 'list-type': '2', 'max-keys': '1000' };
    if (token) q['continuation-token'] = token;
    const r = await s3('GET', '', q);
    const txt = await r.text();
    if (r.status !== 200) throw new Error('ListObjects ' + r.status + ': ' + txt.slice(0, 300));
    for (const m of txt.matchAll(/<Key>([^<]+)<\/Key>/g)) keys.push(m[1]);
    const trunc = /<IsTruncated>true<\/IsTruncated>/.test(txt);
    const nt = txt.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/);
    token = trunc && nt ? nt[1] : '';
  } while (token);
  return keys;
}

// [from, to, expectedCount] —— 顺序敏感：长串先行
const EDITS = {
  20: [
    ['见上一篇[《免费 VPN 精选》]', '见[《免费 VPN 精选》]', 1],
    ['> 上一篇按「三位博主推过什么」选品，这一篇换一把尺子', '> 《免费 VPN 精选》按「三位博主推过什么」选品，这份指南换一把尺子', 1],
    ['两篇的选品口径不同', '两种选品口径不同', 1],
    ['## 为什么还有这一篇', '## 为什么还要再选一次', 1],
    ['上一篇[《免费 VPN 精选》]', '[《免费 VPN 精选》]', 1],
    ['这一篇就把口径换成市场公认', '这份指南就把口径换成市场公认', 1],
    ['| 上一篇已详写，第一梯队 |', '| 《免费 VPN 精选》里已详写，第一梯队 |', 1],
    ['## Windscribe —— 上一篇已详写', '## Windscribe —— 《免费 VPN 精选》里已详写', 1],
    ['它在本篇的榜单里占一席', '它在这份指南的榜单里占一席', 1],
    ['上一篇的主推 nthLink', '《免费 VPN 精选》的主推 nthLink', 1],
    ['## 现实提醒（两篇通用）', '## 现实提醒（两份指南通用）', 1],
    ['（上一篇的 WARP）', '（《免费 VPN 精选》里的 WARP）', 1],
    ['- 上一篇（博主口径）：', '- 博主口径版：', 1],
  ],
  18: [
    ['## 续篇：市场口径版', '## 另一份选法：市场口径版', 1],
    ['本篇是按「博主推过」选的品', '这份是按「博主推过」选的品', 1],
    ['现已另发一篇按全球市场公认口碑选品的完全指南', '另有一份按全球市场公认口碑选品的完全指南', 1],
    ['两篇对照着看才是完整图景', '两份对照着看才是完整图景', 1],
  ],
  2: [
    ['你现在看的这篇文章，就是这个博客的第一篇正式文章。', '你现在看的这篇文章，就是用这个博客写出来的。', 1],
  ],
  4: [
    ['> 这是 ym 系列的又一篇。博客那篇解决「在哪写」，这一篇的 ym-cfip 解决「优选 IP 清单在哪拿」', '> 博客解决「在哪写」，ym-cfip 解决「优选 IP 清单在哪拿」', 1],
  ],
  7: [
    ['换机不用再回来翻文章。## 八、地址汇总', '换机不用再回来翻文章。\n\n## 八、地址汇总', 1],
  ],
  23: [
    ['传上去即可。## 八、地址汇总', '传上去即可。\n\n## 八、地址汇总', 1],
  ],
  3: [
    ['重新部署一次即可。## 八、地址汇总', '重新部署一次即可。\n\n## 八、地址汇总', 1],
  ],
  24: [
    ['Secrets 重配。## 六、边界说清楚', 'Secrets 重配。\n\n## 六、边界说清楚', 1],
  ],
  10: [
    ['当前版本 3.1.6', '当前版本 3.1.8', 1],
    ['本文按官方 README 最新口径（3.1.6）写全', '本文按官方 README 最新口径（3.1.8）写全', 1],
    ['版本与本文的 3.1.6 不完全一致', '版本与本文的 3.1.8 不完全一致', 1],
    ['项目仓库 README（2026-11，版本 3.1.6）', '项目仓库 README（2026-12，版本 3.1.8）', 1],
  ],
  12: [
    ['CFNext 仓库 README 更新日志与面板内家宽模式说明（2026-11，3.1.6）', 'CFNext 仓库 README 更新日志与面板内家宽模式说明（2026-12，3.1.8）', 1],
  ],
};

const MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', mp4: 'video/mp4', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif', mov: 'video/quicktime' };

if (MODE === 'apply') {
  const nowSec = Math.floor(Date.now() / 1000);
  // ---------- 博客正文 ----------
  const ids = Object.keys(EDITS).map(Number);
  const res = await d1(`SELECT id, slug, title, status, content_md, rendered_html, excerpt, word_count FROM posts WHERE id IN (${ids.join(',')})`);
  const rows = res.results;
  if (rows.length !== ids.length) throw new Error(`目标文章数不符: 期望 ${ids.length} 实得 ${rows.length}`);
  // 先在内存里全部替换并断言，任何一条对不上就整体中止（不写库）
  const prepared = [];
  for (const row of rows) {
    let md = row.content_md;
    for (const [from, to, n] of EDITS[row.id]) {
      const cnt = md.split(from).length - 1;
      if (cnt !== n) throw new Error(`post ${row.id} 替换断言失败: 「${from.slice(0, 30)}…」期望 ${n} 处、实际 ${cnt} 处 — 整体中止，未写库`);
      md = md.split(from).join(to);
    }
    const oldR = renderMarkdown(row.content_md);
    const newR = renderMarkdown(md);
    let excerpt = row.excerpt;
    if (row.excerpt === excerptOf(row.content_md, oldR.text)) excerpt = excerptOf(md, newR.text);
    else if (row.excerpt && EDITS[row.id].some(([f]) => row.excerpt.includes(f))) {
      for (const [from, to] of EDITS[row.id]) excerpt = excerpt.split(from).join(to);
    }
    const wc = row.word_count === wordCountOf(oldR.text) ? wordCountOf(newR.text) : row.word_count;
    prepared.push({ row, md, html: newR.html, excerpt, wc });
    log(`post ${row.id} 《${row.title.slice(0, 20)}…》替换断言全过`);
  }
  for (const p of prepared) {
    await d1('UPDATE posts SET content_md = ?, rendered_html = ?, excerpt = ?, word_count = ?, updated_at = ? WHERE id = ?',
      [p.md, p.html, p.excerpt, p.wc, nowSec, p.row.id]);
    await d1('INSERT INTO post_revisions (post_id, title, content_md, note, created_at) VALUES (?, ?, ?, ?, ?)',
      [p.row.id, p.row.title, p.md, '全量检查批量修订 2026-12-07', nowSec]);
    await d1('DELETE FROM post_revisions WHERE post_id = ? AND id NOT IN (SELECT id FROM post_revisions WHERE post_id = ? ORDER BY created_at DESC, id DESC LIMIT 20)', [p.row.id, p.row.id]);
    log(`post ${p.row.id} 已回写 + 存修订`);
  }

  // ---------- R2 Content-Type ----------
  const keys = await listAll();
  let fixed = 0, skipped = 0, failed = [];
  for (const k of keys) {
    const ext = k.split('.').pop().toLowerCase();
    const want = MIME[ext];
    if (!want) { skipped++; continue; }
    const head = await s3('HEAD', k);
    const cur = head.headers.get('content-type');
    if (cur === want) { skipped++; continue; }
    if (cur !== 'application/x-www-form-urlencoded') { log(`跳过 ${k}: 现 CT=${cur}（非错标值，不动）`); skipped++; continue; }
    let ok = false;
    for (let attempt = 0; attempt < 2 && !ok; attempt++) {
      const copy = await s3('PUT', k, {}, {
        'x-amz-copy-source': `/${R2BUCKET}/${k.split('/').map(encodeURIComponent).join('/')}`,
        'x-amz-metadata-directive': 'REPLACE',
        'content-type': want,
      });
      if (copy.status === 200) {
        const h2 = await s3('HEAD', k);
        ok = h2.headers.get('content-type') === want;
      }
    }
    if (ok) fixed++; else failed.push(k);
  }
  log(`R2 修复完成: 改好 ${fixed} 个, 跳过 ${skipped} 个, 失败 ${failed.length} 个`);
  if (failed.length) log('失败清单: ' + failed.join(', '));
  writeFileSync('out/r2-fix-result.json', JSON.stringify({ fixed, skipped, failed }, null, 1));
  log('apply 完成');
}
