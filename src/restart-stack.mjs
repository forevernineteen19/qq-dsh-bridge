// 切换账号 / 重载配置：停掉守护与桥接，再用新配置启动守护（守护会拉起桥接）
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const LOG_DIR = path.join(ROOT, 'logs');
const STATE_DIR = path.join(ROOT, 'state');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function log(msg) {
  const line = `[${new Date().toLocaleString('zh-CN', { hour12: false })}] ${msg}`;
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(path.join(LOG_DIR, `switch-${new Date().toISOString().slice(0, 10)}.log`), line + '\n', 'utf8');
  } catch {}
}

function readPid(file) {
  try {
    const n = Number(fs.readFileSync(file, 'utf8').trim());
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

function findBridgePids() {
  try {
    const ps =
      "$root = $env:QQ_BRIDGE_ROOT; Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like \"*$root*\" -and ($_.CommandLine -match 'bridge\\.mjs' -or $_.CommandLine -match 'supervisor\\.mjs') } | ForEach-Object { $_.ProcessId }";
    const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
      env: { ...process.env, QQ_BRIDGE_ROOT: ROOT },
    });
    return String(out)
      .split(/\s+/)
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n > 0);
  } catch {
    return [];
  }
}

(async () => {
  // 给 HTTP 响应留出发送时间
  await sleep(1800);

  const pids = new Set(
    [readPid(path.join(STATE_DIR, 'supervisor.pid')), readPid(path.join(STATE_DIR, 'bridge.pid')), ...findBridgePids()].filter(Boolean),
  );
  log(`重启栈：停止 pid ${[...pids].join(',') || '（无）'}`);
  for (const pid of pids) {
    try { process.kill(pid); } catch {}
  }
  await sleep(1500);

  try {
    const p = spawn(process.execPath, [path.join(ROOT, 'src', 'supervisor.mjs')], {
      cwd: ROOT,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    p.unref();
    log(`已启动守护 pid ${p.pid}`);
  } catch (e) {
    log(`启动守护失败：${e.message}`);
  }
})();
