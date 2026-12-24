#!/usr/bin/env node
// CI 发布脚本：在工作区已构建好 apps/api/dist 与 apps/web/dist 的前提下，
// 打包 desktop-shell -> app.asar，生成增量更新 zip 与 updates/update.json。
// 用法: node scripts/ci-release.mjs [notesFile]
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const notesFile = process.argv[2];
const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'desktop-shell', 'package.json'), 'utf8'));
const version = String(pkg.version || '').trim();
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`desktop-shell/package.json 版本号无效: ${version}`);
const notes = notesFile && fs.existsSync(notesFile) ? fs.readFileSync(notesFile, 'utf8').trim() : (process.env.UPDATE_NOTES || `咸鱼助手 v${version} 更新`);

const required = [path.join(repoRoot, 'apps/web/dist/index.html'), path.join(repoRoot, 'apps/api/dist/index.js'), path.join(repoRoot, 'apps/api/migrations')];
for (const file of required) if (!fs.existsSync(file)) throw new Error(`缺少构建产物: ${file}`);

const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'xianyu-ci-update-'));
try {
  // app.asar: prefer pre-packed artifact from a previous step, otherwise pack with @electron/asar via npx.
  const prebuilt = process.env.APP_ASAR_PATH && fs.existsSync(process.env.APP_ASAR_PATH) ? process.env.APP_ASAR_PATH : undefined;
  if (prebuilt) fs.copyFileSync(prebuilt, path.join(stage, 'app.asar'));
  else {
    const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
    const packed = spawnSync(npx, ['--yes', '@electron/asar', 'pack', path.join(repoRoot, 'desktop-shell'), path.join(stage, 'app.asar')], { stdio: 'inherit', shell: process.platform === 'win32' });
    if (packed.status !== 0) throw new Error('app.asar 打包失败');
  }
  fs.cpSync(path.join(repoRoot, 'apps/web/dist'), path.join(stage, 'web'), { recursive: true });
  fs.mkdirSync(path.join(stage, 'api'), { recursive: true });
  fs.cpSync(path.join(repoRoot, 'apps/api/dist'), path.join(stage, 'api/dist'), { recursive: true });
  fs.cpSync(path.join(repoRoot, 'apps/api/migrations'), path.join(stage, 'api/migrations'), { recursive: true });
  fs.cpSync(path.join(repoRoot, 'updater'), path.join(stage, 'updater'), { recursive: true });

  const updatesDir = path.join(repoRoot, 'updates');
  fs.mkdirSync(updatesDir, { recursive: true });
  for (const name of fs.readdirSync(updatesDir)) if (/^xianyu-assistant-update-.*\.zip$/.test(name) && name !== `xianyu-assistant-update-${version}.zip`) fs.rmSync(path.join(updatesDir, name), { force: true });
  const fileName = `xianyu-assistant-update-${version}.zip`;
  const zipPath = path.join(updatesDir, fileName);
  fs.rmSync(zipPath, { force: true });
  const tar = process.env.SystemRoot ? path.join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
  const args = process.platform === 'win32' ? ['-a', '-c', '-f', zipPath, '-C', stage, '.'] : ['-a', '-c', '-f', zipPath, '-C', stage, '.'];
  const res = spawnSync(tar, args, { windowsHide: true });
  if (res.status !== 0) {
    const zip = spawnSync('zip', ['-qr', zipPath, '.'], { cwd: stage, windowsHide: true });
    if (zip.status !== 0) throw new Error('更新包压缩失败');
  }
  const data = fs.readFileSync(zipPath);
  const sha256 = crypto.createHash('sha256').update(data).digest('hex');
  if (data.length > 20 * 1024 * 1024) throw new Error(`更新包过大（${(data.length / 1048576).toFixed(1)} MB），超过 jsDelivr 单文件 20MB 限制`);
  const repo = process.env.UPDATE_REPO || 'kaynai1/xianyu-assistant';
  const manifest = { version, publishedAt: new Date().toISOString(), notes, bundle: { fileName, size: data.length, sha256, url: `https://github.com/${repo}/releases/download/v${version}/${fileName}` } };
  fs.writeFileSync(path.join(updatesDir, 'update.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(repoRoot, '.release-notes.txt'), `${notes}\n`, 'utf8');
  fs.writeFileSync(path.join(repoRoot, '.release-version.txt'), `${version}\n`, 'utf8');
  console.log(JSON.stringify({ version, fileName, size: data.length, sha256 }));
} finally { fs.rmSync(stage, { recursive: true, force: true }); }
