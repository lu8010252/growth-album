'use strict';
/* 解密成长册自动备份：growth-album-YYYYMMDD-HHmmss.zip.enc → .zip
   用法：BACKUP_PASSWORD='你的备份密码' node scripts/decrypt-backup.js 备份文件.zip.enc [输出.zip]
   得到的 zip 解压后就是完整的 data 目录（users.json、posts/ 等），
   放回 docker-compose 的 ./data 位置即可恢复。密码不对或文件损坏时解密会失败，不会产出半成品。 */
const crypto = require('crypto');
const fs = require('fs');

const [, , inFile, outArg] = process.argv;
const password = process.env.BACKUP_PASSWORD || '';
if (!inFile || !password) {
  console.error("用法：BACKUP_PASSWORD='备份密码' node scripts/decrypt-backup.js 备份文件.zip.enc [输出.zip]");
  process.exit(2);
}
const outFile = outArg || inFile.replace(/\.enc$/, '') || 'growth-album-backup.zip';

const fd = fs.openSync(inFile, 'r');
const head = Buffer.alloc(4096);
const n = fs.readSync(fd, head, 0, head.length, 0);
fs.closeSync(fd);
const nl = head.indexOf(0x0a, 0);
if (nl < 0 || nl >= n) { console.error('不是成长册备份文件（找不到文件头）'); process.exit(1); }
let meta;
try { meta = JSON.parse(head.slice(0, nl).toString('utf8')); } catch { console.error('备份文件头损坏'); process.exit(1); }
if (meta.magic !== 'growth-album-backup' || meta.version !== 1) { console.error('不是成长册备份文件（magic/version 不符）'); process.exit(1); }

const size = fs.statSync(inFile).size;
const tagStart = size - 16;
if (tagStart <= nl + 1) { console.error('备份文件太短，已损坏'); process.exit(1); }
const tag = Buffer.alloc(16);
const fd2 = fs.openSync(inFile, 'r');
fs.readSync(fd2, tag, 0, 16, tagStart);
fs.closeSync(fd2);

const key = crypto.scryptSync(password, Buffer.from(meta.salt, 'base64'), 32);
const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(meta.iv, 'base64'));
decipher.setAuthTag(tag);

const inp = fs.createReadStream(inFile, { start: nl + 1, end: tagStart - 1 });
const out = fs.createWriteStream(outFile);
let failed = false;
const fail = (e) => {
  if (failed) return; failed = true;
  out.destroy();
  fs.rm(outFile, { force: true }, () => {});
  console.error('解密失败（密码不对或文件已损坏）：' + e.message);
  process.exit(1);
};
inp.on('error', fail);
decipher.on('error', fail);
out.on('error', fail);
out.on('close', () => { if (!failed) console.log(`已解密到 ${outFile}（备份时间 ${meta.createdAt}）。解压后即为完整的 data 目录。`); });
inp.pipe(decipher).pipe(out);
