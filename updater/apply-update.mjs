// Applies a downloaded 咸鱼助手 update bundle after the main app exits, then relaunches it.
// Usage: node apply-update.mjs <parentPid> <zipPath> <appRoot> <resourcesDir> <runtimeDir> <exePath>
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const [, , parentPidArg, zipPath, appRoot, resourcesDir, runtimeDir, exePath] = process.argv;
const parentPid = Number(parentPidArg);
const dataDir = path.join(appRoot, 'data');
const logDir = path.join(dataDir, 'logs');
fs.mkdirSync(logDir, { recursive: true });
const logFile = path.join(logDir, 'updater.log');
const log = (message) => { try { fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${message}\n`); } catch { /* ignore */ } };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

(async () => {
  log(`updater started pid=${process.pid} parent=${parentPid} zip=${zipPath}`);
  for (let i = 0; i < 100 && isAlive(parentPid); i += 1) await sleep(500);
  if (isAlive(parentPid)) throw new Error('等待主程序退出超时');
  await sleep(1500);

  if (!zipPath || !fs.existsSync(zipPath)) throw new Error('更新包不存在');
  const extractDir = path.join(dataDir, 'updates', `extract-${Date.now()}`);
  fs.mkdirSync(extractDir, { recursive: true });
  const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  const result = spawnSync(tar, ['-xf', zipPath, '-C', extractDir], { windowsHide: true });
  if (result.status !== 0) throw new Error(`解压更新包失败: ${result.stderr ? result.stderr.toString() : result.status}`);
  log(`extracted to ${extractDir}`);

  const copyDir = (src, dst) => {
    if (!fs.existsSync(src)) return false;
    fs.rmSync(dst, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.cpSync(src, dst, { recursive: true });
    log(`copied dir ${src} -> ${dst}`);
    return true;
  };

  const asarSrc = path.join(extractDir, 'app.asar');
  if (!fs.existsSync(asarSrc)) throw new Error('更新包缺少 app.asar');
  fs.copyFileSync(asarSrc, path.join(resourcesDir, 'app.asar'));
  log(`copied app.asar -> ${path.join(resourcesDir, 'app.asar')}`);
  copyDir(path.join(extractDir, 'web'), path.join(runtimeDir, 'web'));
  copyDir(path.join(extractDir, 'api', 'dist'), path.join(runtimeDir, 'api', 'dist'));
  copyDir(path.join(extractDir, 'api', 'migrations'), path.join(runtimeDir, 'api', 'migrations'));
  copyDir(path.join(extractDir, 'updater'), path.join(runtimeDir, 'updater'));

  try { fs.rmSync(extractDir, { recursive: true, force: true }); } catch { /* ignore */ }
  try { fs.rmSync(zipPath, { force: true }); } catch { /* ignore */ }

  log(`relaunching ${exePath}`);
  spawn(exePath, [], { detached: true, stdio: 'ignore', cwd: appRoot }).unref();
  await sleep(300);
  process.exit(0);
})().catch((error) => {
  log(`ERROR ${error && error.stack ? error.stack : error}`);
  process.exit(1);
});
