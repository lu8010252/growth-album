'use strict';
/* 冒烟测试：node --test test/
   覆盖最怕回归的几条线：管理员密码长度、分享链接过期/浏览版/撤销、
   删除进回收站与恢复、加密备份与解密、数据文件损坏时不裸奔。 */
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
let proc, base, dataDir, backupDir, cookie = '';

async function req(url, opt = {}) {
  const r = await fetch(base + url, { ...opt, headers: { ...(opt.headers || {}), ...(cookie ? { Cookie: cookie } : {}) }, redirect: 'manual' });
  const setCookie = r.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';')[0];
  return r;
}
const json = (url, body, method = 'POST') => req(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

function startServer(env) {
  const port = 18000 + Math.floor(Math.random() * 2000);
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

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ga-data-'));
  backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ga-backup-'));
  const s = startServer({ DATA_DIR: dataDir, BACKUP_DIR: backupDir, BACKUP_PASSWORD: 'test-backup-password' });
  proc = s.p; base = s.url;
  await waitUp(base, proc);
});
after(() => { if (proc) proc.kill(); });

let postId, mediaId, originalBytes;

test('管理员密码至少 12 位', async () => {
  let r = await json('/api/setup', { name: '爸爸', username: 'dad', password: 'short1' });
  assert.strictEqual(r.status, 400);
  r = await json('/api/setup', { name: '爸爸', username: 'dad', password: 'long-enough-password' });
  assert.strictEqual(r.status, 200);
  assert.ok(cookie.startsWith('sid='));
});

test('发一条带照片的记录', async () => {
  const img = path.join(os.tmpdir(), 'ga-test-' + Date.now() + '.jpg');
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=2000x1000', '-frames:v', '1', img]);
  originalBytes = fs.readFileSync(img);
  const fd = new FormData();
  fd.append('type', 'record'); fd.append('title', '测试记录'); fd.append('body', '正文'); fd.append('date', '2026-12-30');
  fd.append('files', new Blob([originalBytes], { type: 'image/jpeg' }), 'photo.jpg');
  const r = await req('/api/posts', { method: 'POST', body: fd });
  assert.strictEqual(r.status, 200, await r.clone().text().catch(() => ''));
  const p = await r.json();
  postId = p.id; mediaId = p.media[0].id;
  assert.ok(p.media[0].view, '应生成浏览版');
});

test('分享默认 7 天过期 + 浏览版，旧链接随新链接失效，撤销后 404', async () => {
  let r = await json('/api/share', { postId, mediaId });
  assert.strictEqual(r.status, 200);
  const s1 = await r.json();
  assert.strictEqual(s1.original, false);
  assert.ok(s1.exp > Date.now() + 6 * 864e5 && s1.exp < Date.now() + 8 * 864e5, '默认 7 天过期');
  const f1 = Buffer.from(await (await fetch(base + s1.url + '/file')).arrayBuffer());
  assert.notDeepStrictEqual(f1, originalBytes, '默认应发浏览版而不是原图');

  r = await json('/api/share', { postId, mediaId, days: 30, original: true });
  const s2 = await r.json();
  assert.strictEqual((await fetch(base + s1.url)).status, 404, '旧链接应失效');
  const f2 = Buffer.from(await (await fetch(base + s2.url + '/file')).arrayBuffer());
  assert.deepStrictEqual(f2, originalBytes, '选原文件时应发原图');

  r = await json('/api/share', { postId, mediaId }, 'DELETE');
  assert.strictEqual(r.status, 200);
  assert.strictEqual((await fetch(base + s2.url)).status, 404, '撤销后应 404');
});

test('删除进回收站，可恢复，恢复后旧分享不复活', async () => {
  const s = await (await json('/api/share', { postId, mediaId })).json();
  let r = await req('/api/posts/' + postId, { method: 'DELETE' });
  assert.strictEqual(r.status, 200);
  assert.strictEqual((await req('/api/posts/' + postId)).status, 404);
  assert.strictEqual((await fetch(base + s.url)).status, 404, '进回收站后分享应失效');

  const trash = await (await req('/api/trash')).json();
  assert.strictEqual(trash.length, 1);
  assert.strictEqual(trash[0].title, '测试记录');

  r = await req('/api/trash/' + encodeURIComponent(trash[0].name) + '/restore', { method: 'POST' });
  assert.strictEqual(r.status, 200);
  assert.strictEqual((await req('/api/posts/' + postId)).status, 200);
  assert.strictEqual((await fetch(base + s.url)).status, 404, '恢复后旧分享链接不应复活');
});

test('加密备份可解密，错密码解不开', async () => {
  let r = await req('/api/backup', { method: 'POST' });
  assert.strictEqual(r.status, 202);
  let last = null;
  for (let i = 0; i < 50 && !last; i++) {
    await new Promise((res) => setTimeout(res, 300));
    const st = await (await req('/api/backup')).json();
    if (st.last && !st.running) last = st.last;
    assert.strictEqual(st.lastError, '');
  }
  assert.ok(last, '备份应完成');
  const enc = path.join(backupDir, last.name);
  const outZip = path.join(backupDir, 'out.zip');
  assert.throws(() => execFileSync('node', ['scripts/decrypt-backup.js', enc, outZip],
    { cwd: ROOT, env: { ...process.env, BACKUP_PASSWORD: 'wrong-password' }, stdio: 'pipe' }));
  execFileSync('node', ['scripts/decrypt-backup.js', enc, outZip],
    { cwd: ROOT, env: { ...process.env, BACKUP_PASSWORD: 'test-backup-password' }, stdio: 'pipe' });
  const zip = fs.readFileSync(outZip);
  assert.strictEqual(zip.slice(0, 2).toString(), 'PK');
  assert.ok(zip.includes(Buffer.from('users.json')), '备份应含 users.json');
  assert.ok(zip.includes(Buffer.from('测试记录')), '备份应含记录内容');
});

test('users.json 损坏时从 .bak 恢复，.bak 也坏时拒绝启动（不开放重建管理员）', async () => {
  // 当前 dataDir 里已有 users.json 和 .bak（多次写入后）
  const usersFile = path.join(dataDir, 'users.json');
  assert.ok(fs.existsSync(usersFile + '.bak'), '应有 .bak');
  const good = fs.readFileSync(usersFile, 'utf8');
  fs.writeFileSync(usersFile, '{corrupt');
  let s = startServer({ DATA_DIR: dataDir });
  try {
    await waitUp(s.url, s.p);
    const init = await (await fetch(s.url + '/api/init')).json();
    assert.strictEqual(init.needSetup, false, '损坏恢复后不应开放创建管理员');
  } finally { s.p.kill(); }

  fs.writeFileSync(usersFile, '{corrupt');
  fs.writeFileSync(usersFile + '.bak', '{also corrupt');
  s = startServer({ DATA_DIR: dataDir });
  const code = await new Promise((res) => { s.p.on('exit', res); setTimeout(() => { s.p.kill(); res(null); }, 8000); });
  assert.notStrictEqual(code, null, '双损坏时应拒绝启动退出');
  assert.ok(s.p.log.includes('拒绝启动'), '日志应说明拒绝启动：' + s.p.log);
  fs.writeFileSync(usersFile, good);
});
