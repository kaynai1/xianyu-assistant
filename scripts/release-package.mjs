#!/usr/bin/env node
// 咸鱼助手 发布脚本：把已安装目录中“会随版本更新”的部分打成增量更新包，并生成 updates/update.json。
// 用法: node scripts/release-package.mjs [appDir=D:/FishAgent] [notesFile]
//   appDir  已安装的软件目录（含 FishAgent.exe、resources/app.asar、resources/rt/...）
//   notesFile  可选的更新说明文本文件（默认读取环境变量 UPDATE_NOTES 或使用通用说明）
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const appDir = path.resolve(process.argv[2] || 'D:/FishAgent');
const notesFile = process.argv[3];
const shellPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'desktop-shell', 'package.json'), 'utf8'));
const version = String(shellPkg.version || '').trim();
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`desktop-shell/package.json 版本号无效: ${version}`);

const resourcesDir = path.join(appDir, 'resources');
const runtimeDir = path.join(resourcesDir, 'rt');
const asarPath = path.join(resourcesDir, 'app.asar');
for (const required of [asarPath, path.join(runtimeDir, 'web', 'index.html'), path.join(runtimeDir, 'api', 'dist', 'index.js'), path.join(runtimeDir, 'updater', 'apply-update.mjs')]) {
  if (!fs.existsSync(required)) throw new Error(`缺少需要打包的文件: ${required}`);
}
const notes = notesFile && fs.existsSync(notesFile)
  ? fs.readFileSync(notesFile, 'utf8').trim()
  : (process.env.UPDATE_NOTES || `咸鱼助手 v${version} 更新`);

const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'xianyu-update-'));
try {
  fs.copyFileSync(asarPath, path.join(stage, 'app.asar'));
  fs.cpSync(path.join(runtimeDir, 'web'), path.join(stage, 'web'), { recursive: true });
  fs.mkdirSync(path.join(stage, 'api'), { recursive: true });
  fs.cpSync(path.join(runtimeDir, 'api', 'dist'), path.join(stage, 'api', 'dist'), { recursive: true });
  fs.cpSync(path.join(runtimeDir, 'api', 'migrations'), path.join(stage, 'api', 'migrations'), { recursive: true });
  fs.cpSync(path.join(runtimeDir, 'updater'), path.join(stage, 'updater'), { recursive: true });

  const updatesDir = path.join(repoRoot, 'updates');
  fs.mkdirSync(updatesDir, { recursive: true });
  for (const name of fs.readdirSync(updatesDir)) if (/^xianyu-assistant-update-.*\.zip$/.test(name)) fs.rmSync(path.join(updatesDir, name), { force: true });
  const fileName = `xianyu-assistant-update-${version}.zip`;
  const zipPath = path.join(updatesDir, fileName);
  const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  const packed = spawnSync(tar, ['-a', '-c', '-f', zipPath, '-C', stage, '.'], { windowsHide: true });
  if (packed.status !== 0) throw new Error(`打包失败: ${packed.stderr ? packed.stderr.toString() : packed.status}`);
  const data = fs.readFileSync(zipPath);
  const sha256 = crypto.createHash('sha256').update(data).digest('hex');
  if (data.length > 20 * 1024 * 1024) throw new Error(`更新包过大（${(data.length / 1048576).toFixed(1)} MB），超过 jsDelivr 单文件 20MB 限制`);
  const repo = process.env.UPDATE_REPO || 'kaynai1/xianyu-assistant';
  const manifest = { version, publishedAt: new Date().toISOString(), notes, bundle: { fileName, size: data.length, sha256, url: `https://github.com/${repo}/releases/download/v${version}/${fileName}` } };
  fs.writeFileSync(path.join(updatesDir, 'update.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify({ version, fileName, size: data.length, sha256, manifest: path.join(updatesDir, 'update.json') }, null, 2));
} finally {
  fs.rmSync(stage, { recursive: true, force: true });
}
