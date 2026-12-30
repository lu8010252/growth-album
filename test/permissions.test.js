'use strict';
/* 权限回归 + 新功能测试：node --test test/
   覆盖最怕改坏的边界：私密日记连管理员也看不到、只读账号不能写、
   胶囊未开启谁也看不了内容、悄悄话只给指定的人、分享只能分享成长记录；
   以及上传去重、HEIC 缩略图、ntfy 提醒、数据格式版本降级保护。 */
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn, execFileSync, execSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
let proc, base, dataDir, ntfyServer, ntfyHits = [];
const cookies = {};

async function req(user, url, opt = {}) {
  const r = await fetch(base + url, { ...opt, headers: { ...(opt.headers || {}), ...(cookies[user] ? { Cookie: cookies[user] } : {}) }, redirect: 'manual' });
  const sc = r.headers.get('set-cookie');
  if (sc && user) cookies[user] = sc.split(';')[0];
  return r;
}
const json = (user, url, body, method = 'POST') => req(user, url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const pad = (n) => String(n).padStart(2, '0');
const dayStr = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

function startServer(env) {
  const port = 20000 + Math.floor(Math.random() * 2000);
  const p = spawn('node', ['server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(port), ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  p.log = '';
  p.stdout.on('data', (d) => { p.log += d; });
  p.stderr.on('data', (d) => { p.log += d; });
  return { p, url: `http://127.0.0.1:${port}` };
}
async function waitUp(url, p, ms = 10000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (p.exitCode !== null) throw new Error('服务提前退出：' + p.log);
    try { const r = await fetch(url + '/api/init'); if (r.ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('服务启动超时：' + p.log);
}

let kidId, recordId, diaryId, imgBytes;

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ga-perm-'));
  ntfyServer = http.createServer((rq, rs) => {
    let b = ''; rq.on('data', (c) => { b += c; });
    rq.on('end', () => { try { ntfyHits.push(JSON.parse(b)); } catch {} rs.end('{}'); });
  });
  await new Promise((r) => ntfyServer.listen(0, '127.0.0.1', r));
  const s = startServer({
    DATA_DIR: dataDir,
    NTFY_URL: `http://127.0.0.1:${ntfyServer.address().port}/growth-album`,
    NTFY_HOUR: '0',
  });
  proc = s.p; base = s.url;
  await waitUp(base, proc);

  await json('admin', '/api/setup', { name: '爸爸', username: 'dad', password: 'long-enough-password' });
  const now = new Date();
  const birthday = dayStr(new Date(now.getFullYear() - 10, now.getMonth(), now.getDate()));
  const kid = await (await json('admin', '/api/kids', { name: '心语', birthday, emoji: '🌸' })).json();
  kidId = kid.id;
  await json('admin', '/api/users', { name: '妈妈', username: 'mom', password: 'mom-pass', role: 'member' });
  await json('admin', '/api/users', { name: '奶奶', username: 'gran', password: 'gran-pass', role: 'viewer' });
  await json('admin', '/api/users', { name: '心语', username: 'xinyu', password: 'kid-pass', role: 'child', kidId });
  for (const [u, un, pw] of [['mom', 'mom', 'mom-pass'], ['gran', 'gran', 'gran-pass'], ['kid', 'xinyu', 'kid-pass']]) {
    const r = await json(u, '/api/login', { username: un, password: pw });
    assert.strictEqual(r.status, 200, u + ' 登录');
  }
});
after(() => { if (proc) proc.kill(); if (ntfyServer) ntfyServer.close(); });

test('未登录 401，只读账号不能写', async () => {
  assert.strictEqual((await req(null, '/api/posts')).status, 401);
  assert.strictEqual((await json('gran', '/api/posts', { type: 'record', title: 'x' })).status, 403);
  assert.strictEqual((await json('gran', '/api/growth', { kidId, date: dayStr(new Date()), height: 140 })).status, 403);
  assert.strictEqual((await req('gran', '/api/users')).status, 403, '非管理员不能看账号列表');
});

test('私密日记：管理员和孩子都看不到，家人可见的日记管理员也不能改', async () => {
  const d = await (await json('mom', '/api/posts', { type: 'diary', title: '妈妈的日记', body: '秘密', visibility: 'private' })).json();
  diaryId = d.id;
  assert.strictEqual((await req('admin', '/api/posts/' + diaryId)).status, 404, '管理员看不到私密日记');
  assert.strictEqual((await req('kid', '/api/posts/' + diaryId)).status, 404);
  const list = await (await req('admin', '/api/posts?type=diary')).json();
  assert.ok(!list.items.some((p) => p.id === diaryId), '列表里也不应出现');

  const fam = await (await json('mom', '/api/posts', { type: 'diary', title: '家人日记', body: 'hi', visibility: 'family' })).json();
  assert.strictEqual((await req('admin', '/api/posts/' + fam.id)).status, 200, '家人可见的能看');
  assert.strictEqual((await json('admin', '/api/posts/' + fam.id, { title: '改掉' }, 'PUT')).status, 403, '但管理员不能改别人的日记');
  assert.strictEqual((await json('mom', '/api/posts/' + fam.id, { title: '改好了' }, 'PUT')).status, 200, '作者本人能改');
});

test('成长记录：全家能看，只读不能改删，管理员能改', async () => {
  const now = new Date();
  const lastYear = dayStr(new Date(now.getFullYear() - 1, now.getMonth(), now.getDate()));
  const r = await (await json('mom', '/api/posts', { type: 'record', title: '去年的今天', body: '玩水', date: lastYear, kidIds: kidId })).json();
  recordId = r.id;
  assert.strictEqual((await req('gran', '/api/posts/' + recordId)).status, 200);
  assert.strictEqual((await json('gran', '/api/posts/' + recordId, { title: 'x' }, 'PUT')).status, 403);
  assert.strictEqual((await req('gran', '/api/posts/' + recordId, { method: 'DELETE' })).status, 403);
  assert.strictEqual((await json('admin', '/api/posts/' + recordId, { title: '去年的今天' }, 'PUT')).status, 200);
});

test('悄悄话只给指定的人看', async () => {
  const r = await json('mom', `/api/posts/${recordId}/comments`, { text: '只给管理员的话', whisper: { type: 'admin' } });
  assert.strictEqual(r.status, 200);
  const asGran = await (await req('gran', '/api/posts/' + recordId)).json();
  assert.ok(!asGran.comments.some((c) => c.text.includes('只给管理员')), '奶奶看不到');
  const asAdmin = await (await req('admin', '/api/posts/' + recordId)).json();
  assert.ok(asAdmin.comments.some((c) => c.text.includes('只给管理员')), '管理员能看到');
});

test('时间胶囊未开启：收信孩子只看到封存状态，其他人看不到，作者也不能评论', async () => {
  const unlock = dayStr(new Date(Date.now() + 365 * 864e5));
  const c = await (await json('mom', '/api/posts', { type: 'capsule', title: '给未来的信', body: '秘密内容', visibility: 'private', kidIds: kidId, unlockMode: 'date', unlockDate: unlock })).json();
  const asKid = await (await req('kid', '/api/posts/' + c.id)).json();
  assert.strictEqual(asKid.locked, true);
  assert.strictEqual(asKid.title, '', '未开启不给标题');
  assert.strictEqual(asKid.body, '', '未开启不给正文');
  assert.strictEqual((await req('gran', '/api/posts/' + c.id)).status, 404);
  assert.strictEqual((await req('admin', '/api/posts/' + c.id)).status, 404, '私密胶囊管理员也看不到');
  assert.strictEqual((await json('mom', `/api/posts/${c.id}/comments`, { text: 'hi' })).status, 403, '封存中不能评论');
  assert.strictEqual((await json('mom', '/api/share', { postId: c.id, mediaId: 'x' })).status, 403, '胶囊不能分享');
});

test('分享只能分享成长记录，且要有编辑权', async () => {
  assert.strictEqual((await json('mom', '/api/share', { postId: diaryId, mediaId: 'x' })).status, 403, '日记不能分享');
  assert.strictEqual((await json('gran', '/api/share', { postId: recordId, mediaId: 'x' })).status, 403, '只读账号不能分享');
});

test('成长数据：别人记的不能改，管理员能改', async () => {
  const g = await (await json('mom', '/api/growth', { kidId, date: dayStr(new Date()), height: 141 })).json();
  assert.ok(g.id);
  // 孩子账号不是记录者也不是管理员
  assert.strictEqual((await json('kid', '/api/growth/' + g.id, { kidId, date: dayStr(new Date()), height: 142 }, 'PUT')).status, 403);
  assert.strictEqual((await json('admin', '/api/growth/' + g.id, { kidId, date: dayStr(new Date()), height: 142 }, 'PUT')).status, 200);
});

test('上传去重：同一条里重复文件跳过，其他记录里有只提醒', async () => {
  const img = path.join(os.tmpdir(), 'ga-dup-' + Date.now() + '.jpg');
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=800x600', '-frames:v', '1', img]);
  imgBytes = fs.readFileSync(img);
  const fd = new FormData();
  fd.append('type', 'record'); fd.append('title', '去重测试'); fd.append('date', '2020-01-02');
  fd.append('files', new Blob([imgBytes], { type: 'image/jpeg' }), 'a.jpg');
  fd.append('files', new Blob([imgBytes], { type: 'image/jpeg' }), 'a-copy.jpg');
  const p = await (await req('mom', '/api/posts', { method: 'POST', body: fd })).json();
  assert.strictEqual(p.media.length, 1, '重复文件只存一份');
  assert.strictEqual(p.dupSkipped, 1);

  const fd2 = new FormData();
  fd2.append('files', new Blob([imgBytes], { type: 'image/jpeg' }), 'a-again.jpg');
  const p2 = await (await req('mom', `/api/posts/${p.id}/media`, { method: 'POST', body: fd2 })).json();
  assert.strictEqual(p2.media.length, 1, '追加同一文件也跳过');
  assert.strictEqual(p2.dupSkipped, 1);

  const fd3 = new FormData();
  fd3.append('type', 'record'); fd3.append('title', '另一条'); fd3.append('date', '2020-01-03');
  fd3.append('files', new Blob([imgBytes], { type: 'image/jpeg' }), 'a.jpg');
  const p3 = await (await req('mom', '/api/posts', { method: 'POST', body: fd3 })).json();
  assert.strictEqual(p3.media.length, 1, '发到另一条记录照常保存');
  assert.strictEqual(p3.dupElsewhere, 1, '但提醒其他记录里有');
});

test('HEIC 照片能生成缩略图和浏览图', async (t) => {
  // 本机没有 HEVC 编码器造不出真 HEIC，用 AV1 编码的 HEIF 容器代替（.heic 后缀）；
  // ffmpeg 解不了时 server 会走 heif-convert 兜底（Docker 镜像装了 libheif-examples）。
  const jpg = path.join(os.tmpdir(), 'ga-heic-src-' + Date.now() + '.jpg');
  const heic = jpg.replace(/\.jpg$/, '.heic');
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=green:s=1200x900', '-frames:v', '1', jpg]);
  try {
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', jpg, '-c:v', 'libaom-av1', '-still-picture', '1', heic.replace(/\.heic$/, '.avif')]);
    fs.copyFileSync(heic.replace(/\.heic$/, '.avif'), heic);
  } catch { return t.skip('本机 ffmpeg 没有 AV1 编码器，跳过 HEIC 测试'); }
  const fd = new FormData();
  fd.append('type', 'record'); fd.append('title', 'HEIC 测试'); fd.append('date', '2020-02-02');
  fd.append('files', new Blob([fs.readFileSync(heic)], { type: 'image/heic' }), 'photo.heic');
  const p = await (await req('mom', '/api/posts', { method: 'POST', body: fd })).json();
  assert.ok(p.media[0].thumb, 'HEIC 应有缩略图');
  assert.ok(p.media[0].view, 'HEIC 应有浏览图');
  const r = await req('mom', p.media[0].thumb);
  assert.strictEqual(r.status, 200);
});

test('ntfy 提醒：生日 + 那年今日推送一次，不重复推', async () => {
  const st = await (await req('admin', '/api/notify')).json();
  assert.strictEqual(st.configured, true);
  assert.ok(st.today >= 2, '今天应有生日和那年今日两条');
  const r1 = await (await json('admin', '/api/notify/run', {})).json();
  assert.ok(r1.sent >= 2, '应推送');
  assert.strictEqual(ntfyHits.length, 1, '合并成一条推送');
  assert.ok(ntfyHits[0].message.includes('生日'), ntfyHits[0].message);
  assert.ok(ntfyHits[0].message.includes('年前的今天'), ntfyHits[0].message);
  assert.ok(!ntfyHits[0].message.includes('秘密'), '不推日记内容');
  const r2 = await (await json('admin', '/api/notify/run', {})).json();
  assert.strictEqual(r2.sent, 0, '同一天不重复推');
  assert.strictEqual((await req('mom', '/api/notify')).status, 403, '提醒状态只有管理员能看');
});

test('ntfy 提醒可在后台设置：改地址/关闭/格式校验', async () => {
  assert.strictEqual((await json('admin', '/api/notify/config', { url: '不是地址' }, 'PUT')).status, 400);
  assert.strictEqual((await json('admin', '/api/notify/config', { url: 'https://ntfy.example.com' }, 'PUT')).status, 400, '没主题名不行');
  assert.strictEqual((await json('mom', '/api/notify/config', { url: '' }, 'PUT')).status, 403, '只有管理员能改');
  let r = await json('admin', '/api/notify/config', { url: '', hour: 8 }, 'PUT');
  assert.strictEqual(r.status, 200);
  let st = await (await req('admin', '/api/notify')).json();
  assert.strictEqual(st.configured, false, '地址留空＝关闭（后台设置优先于环境变量）');
  assert.strictEqual(st.hour, 8);
  const url = `http://127.0.0.1:${ntfyServer.address().port}/growth-album`;
  r = await json('admin', '/api/notify/config', { url, hour: 9 }, 'PUT');
  assert.strictEqual(r.status, 200);
  st = await (await req('admin', '/api/notify')).json();
  assert.strictEqual(st.configured, true);
  assert.strictEqual(st.url, url);
});

test('数据格式版本：meta.json 记录版本，降级打开拒绝启动', async () => {
  const meta = JSON.parse(fs.readFileSync(path.join(dataDir, 'meta.json'), 'utf8'));
  assert.strictEqual(meta.version, 1);
  const stats = await (await req('admin', '/api/stats')).json();
  assert.strictEqual(stats.dataVersion, 1);

  proc.kill();
  await new Promise((r) => setTimeout(r, 300));
  fs.writeFileSync(path.join(dataDir, 'meta.json'), JSON.stringify({ version: 99 }));
  const s = startServer({ DATA_DIR: dataDir });
  const code = await new Promise((res) => { s.p.on('exit', res); setTimeout(() => { s.p.kill(); res(null); }, 8000); });
  assert.notStrictEqual(code, null, '新版本数据被旧程序打开应拒绝启动');
  assert.ok(s.p.log.includes('拒绝启动'), s.p.log);
  proc = null;
});
