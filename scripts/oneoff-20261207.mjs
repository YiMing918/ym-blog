// oneoff-20261207.mjs — 全量检查批量修复一次性脚本（2026-12-07）
// MODE=dryrun：只读——导出目标文章全文 + 渲染一致性校验 + R2 桶清单与 Content-Type 现状。
// MODE=apply ：执行修复（博客正文替换+重渲染回写；R2 139 张图 CopyObject 改 Content-Type）。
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

// ---------- D1 ----------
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

// ---------- S3 SigV4 ----------
const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const hmac = (k, s) => createHmac('sha256', k).update(s).digest();
function signKey(date, region) {
  const kDate = hmac('AWS4' + R2SK, date);
  const kRegion = hmac(kDate, region);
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
  const sig = createHmac('sha256', signKey(date, 'auto')).update(sts).digest('hex');
  const url = `${R2EP}${path}${qs ? '?' + qs : ''}`;
  const resp = await fetch(url, { method, headers: { ...headers, Authorization: `AWS4-HMAC-SHA256 Credential=${R2AK}/${scope}, SignedHeaders=${signedHeaders}, Signature=${sig}` } });
  return resp;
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

// ---------- 博客目标文章 ----------
const TARGET_TITLES = [
  '免费 VPN 完全指南', '免费 VPN 精选', '这个博客是怎么搭起来的', '把优选 IP 清单做成一个站',
  '影视仓接口三天两头失效', '站挂了自己都不知道', 'ym-ip：一页测全', '传个文件还要注册装 App',
  'CFNext 部署教程', 'CFNext 家宽模式教程',
];
const WATCH_PATTERNS = ['上一篇', '这一篇', '本篇', '续篇', '第一篇', '两篇', '3.1.6', '## 八、地址汇总', '## 六、边界说清楚', '又一篇', '那篇'];

async function loadPosts() {
  const rows = [];
  for (const t of TARGET_TITLES) {
    const res = await d1('SELECT id, slug, type, title, status, content_md, rendered_html, excerpt, word_count, updated_at FROM posts WHERE title LIKE ?', [`${t}%`]);
    for (const row of res.results) rows.push(row);
  }
  return rows;
}

function contexts(md, pat) {
  const out = [];
  let i = 0;
  while ((i = md.indexOf(pat, i)) !== -1) {
    out.push(md.slice(Math.max(0, i - 45), i + pat.length + 45).replace(/\n/g, '⏎'));
    i += pat.length;
  }
  return out;
}

if (MODE === 'dryrun') {
  const posts = await loadPosts();
  log(`目标文章命中 ${posts.length} 篇`);
  const dump = [];
  for (const p of posts) {
    log(`\n=== #${p.id} [${p.status}] ${p.title} (slug=${p.slug}, md=${p.content_md.length}字)`);
    const rendered = renderMarkdown(p.content_md);
    log(`渲染一致性: ${rendered.html === p.rendered_html ? '✓ 与库内 rendered_html 逐字一致' : '✗ 不一致（库内 ' + (p.rendered_html || '').length + ' vs 重渲染 ' + rendered.html.length + '）'}`);
    log(`摘要: 库内=${JSON.stringify((p.excerpt || '').slice(0, 60))} | 自动=${JSON.stringify(excerptOf(p.content_md, rendered.text).slice(0, 60))} | 字数 库内=${p.word_count} 自动=${wordCountOf(rendered.text)}`);
    for (const pat of WATCH_PATTERNS) {
      const ctxs = contexts(p.content_md, pat);
      if (ctxs.length) { log(`  「${pat}」×${ctxs.length}:`); for (const c of ctxs) log('    …' + c + '…'); }
    }
    dump.push({ id: p.id, slug: p.slug, title: p.title, status: p.status, content_md: p.content_md, excerpt: p.excerpt });
  }
  writeFileSync('out/posts-dump.json', JSON.stringify(dump, null, 1));

  // R2 清单
  const keys = await listAll();
  log(`\nR2 桶 ${R2BUCKET} 对象总数: ${keys.length}`);
  const listing = [];
  let wrong = 0;
  for (const k of keys) {
    const h = await s3('HEAD', k);
    const ct = h.headers.get('content-type');
    listing.push({ key: k, contentType: ct, cacheControl: h.headers.get('cache-control'), contentDisposition: h.headers.get('content-disposition'), etag: h.headers.get('etag'), length: h.headers.get('content-length') });
    if (ct === 'application/x-www-form-urlencoded') wrong++;
  }
  log(`Content-Type 错标(application/x-www-form-urlencoded) 对象数: ${wrong}`);
  const byExt = {};
  for (const l of listing) { const ext = l.key.split('.').pop().toLowerCase(); byExt[ext] = byExt[ext] || { n: 0, wrong: 0 }; byExt[ext].n++; if (l.contentType === 'application/x-www-form-urlencoded') byExt[ext].wrong++; }
  log('按扩展名:', JSON.stringify(byExt));
  writeFileSync('out/r2-listing.json', JSON.stringify(listing, null, 1));
  log('dryrun 完成');
}
