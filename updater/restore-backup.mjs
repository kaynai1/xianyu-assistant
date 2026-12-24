// Restores a 咸鱼助手 backup zip after the main app exits, then relaunches it.
// Usage: node restore-backup.mjs <parentPid> <zipPath> <appRoot> <resourcesDir> <runtimeDir> <exePath>
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const [, , parentPidArg, zipPath, appRoot, resourcesDir, runtimeDir, exePath] = process.argv;
const parentPid = Number(parentPidArg);
const dataDir = path.join(appRoot, 'data');
const logDir = path.join(dataDir, 'logs');
fs.mkdirSync(logDir, { recursive: true });
const logFile = path.join(logDir, 'restore.log');
const log = (message) => { try { fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${message}\n`); } catch { /* ignore */ } };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const pgBin = path.join(runtimeDir, 'pgsql', 'bin');
const run = (exe, args, options = {}) => spawnSync(exe, args, { windowsHide: true, encoding: 'utf8', timeout: 180000, ...options });

(async () => {
  log(`restore started pid=${process.pid} parent=${parentPid} zip=${zipPath}`);
  try {
    for (let i = 0; i < 100 && isAlive(parentPid); i += 1) await sleep(500);
    if (isAlive(parentPid)) throw new Error('等待主程序退出超时');
    await sleep(1500);
    if (!zipPath || !fs.existsSync(zipPath)) throw new Error('备份文件不存在');
    const stage = path.join(dataDir, `.restore-${Date.now()}`);
    fs.mkdirSync(stage, { recursive: true });
    const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    const unpack = run(tar, ['-xf', zipPath, '-C', stage]);
    if (unpack.status !== 0) throw new Error('解压备份失败: ' + String(unpack.stderr || unpack.status).slice(0, 200));
    const sqlPath = path.join(stage, 'db.sql');
    if (!fs.existsSync(sqlPath)) throw new Error('备份缺少 db.sql');
    log('extracted backup');

    // Recreate a clean PostgreSQL data directory and restore the dump.
    const pgData = path.join(dataDir, 'pgdata');
    try { fs.rmSync(pgData, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch (error) { log('warn removing pgdata: ' + error.message); }
    const init = run(path.join(pgBin, 'initdb.exe'), ['-D', pgData, '-U', 'xianyu', '-A', 'trust', '-E', 'UTF8', '--locale=C']);
    if (init.status !== 0) throw new Error('initdb 失败: ' + String(init.stderr || init.status).slice(0, 200));
    log('initdb done');
    const pg = spawn(path.join(pgBin, 'postgres.exe'), ['-D', pgData, '-p', '55432', '-h', '127.0.0.1'], { stdio: 'ignore', windowsHide: true });
    let ready = false;
    for (let i = 0; i < 60 && !ready; i += 1) {
      const check = run(path.join(pgBin, 'pg_isready.exe'), ['-h', '127.0.0.1', '-p', '55432']);
      if (check.status === 0) ready = true; else await sleep(500);
    }
    if (!ready) throw new Error('临时 PostgreSQL 启动超时');
    const createdb = run(path.join(pgBin, 'createdb.exe'), ['-h', '127.0.0.1', '-p', '55432', '-U', 'xianyu', 'xianyu_agent']);
    if (createdb.status !== 0) throw new Error('createdb 失败: ' + String(createdb.stderr || createdb.status).slice(0, 200));
    const restore = run(path.join(pgBin, 'psql.exe'), ['-h', '127.0.0.1', '-p', '55432', '-U', 'xianyu', '-d', 'xianyu_agent', '-v', 'ON_ERROR_STOP=1', '-f', sqlPath]);
    log('psql restore status=' + restore.status + (restore.status !== 0 ? ' err=' + String(restore.stderr || '').slice(0, 300) : ''));
    run(path.join(pgBin, 'pg_ctl.exe'), ['-D', pgData, '-m', 'fast', 'stop']);
    try { pg.kill(); } catch { /* ignore */ }
    await sleep(1200);
    if (restore.status !== 0) throw new Error('数据库恢复失败: ' + String(restore.stderr || '').slice(0, 200));

    for (const name of ['secret.key', 'remembered-login.json']) { const src = path.join(stage, name); if (fs.existsSync(src)) fs.copyFileSync(src, path.join(dataDir, name)); }
    for (const dir of ['runtime-config', 'objects']) { const src = path.join(stage, dir); if (fs.existsSync(src)) { fs.rmSync(path.join(dataDir, dir), { recursive: true, force: true }); fs.cpSync(src, path.join(dataDir, dir), { recursive: true }); } }
    try { fs.rmSync(stage, { recursive: true, force: true }); } catch { /* ignore */ }
    log('restore completed, relaunching');
  } catch (error) {
    log('ERROR ' + (error && error.stack || error));
  } finally {
    try { spawn(exePath, [], { detached: true, stdio: 'ignore', cwd: appRoot }).unref(); } catch { /* ignore */ }
    await sleep(300);
    process.exit(0);
  }
})();
