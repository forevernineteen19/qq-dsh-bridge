#!/usr/bin/env node
/**
 * QQ ↔ DSH 一键准备 / 自检
 * ------------------------------------------------------------
 * 双击 setup.cmd 会运行它：
 *   1. 检查 Node / DSH / SnowLuma 是否就位
 *   2. 整理 OneBot 端口（机器人号 3000/3001，别的号自动避开，防止重启后抢端口）
 *   3. 启动守护（它负责拉起 SnowLuma 和桥接）
 *   4. 等监视台上线，打印当前状态，并打开浏览器
 *   5. 如果机器人 QQ 还没登录，会给出明确提示
 *
 * 用法：
 *   node src/preflight.mjs           运行并打开浏览器
 *   node src/preflight.mjs --no-open 不打开浏览器
 */

import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { snowLumaProcessPids } from './snowluma-guard.mjs';
import { ensureConfigInteractive } from './init-config.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CFG_PATH = path.join(ROOT, 'config.json');
const STATE_DIR = path.join(ROOT, 'state');
const UI_URL = 'http://127.0.0.1:3200';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readJsonFile(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

let problems = 0;
const ok = (m) => console.log(`  ✔ ${m}`);
const warn = (m) => console.log(`  ! ${m}`);
const fail = (m) => { problems++; console.log(`  ✘ ${m}`); };
const step = (n, t) => console.log(`\n[${n}] ${t}`);

function isPortOpen(host, port, timeoutMs = 1200) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(v);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

function readPid(file) {
  try {
    const n = Number(fs.readFileSync(file, 'utf8').trim());
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

function isPidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function findPidByPort(port) {
  try {
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `(Get-NetTCPConnection -LocalPort ${Number(port)} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess`,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 15000 },
    );
    const pid = Number(String(out).trim());
    return Number.isFinite(pid) && pid > 0 ? pid : 0;
  } catch {
    return 0;
  }
}

/** 读所有 onebot_<uin>.json，保证机器人号端口不被其他账号占用 */
function ensureOneBotPorts(cfg) {
  const dir = path.join(cfg.snowluma.homeDir, 'config');
  if (!fs.existsSync(dir)) {
    warn(`SnowLuma 配置目录不存在：${dir}`);
    return { changed: false, botFile: null };
  }
  const files = fs.readdirSync(dir).filter((f) => /^onebot_\d+\.json$/.test(f));
  const botUin = Number(cfg.snowluma.botUin);
  const botName = `onebot_${botUin}.json`;
  const botFile = path.join(dir, botName);
  if (!fs.existsSync(botFile)) {
    warn(`还没有 ${botName}：请先登录 QQ ${botUin} 一次（SnowLuma 会自动生成），然后重新运行 setup.cmd`);
    return { changed: false, botFile: null };
  }

  const configs = files.map((f) => ({
    file: path.join(dir, f),
    uin: Number((f.match(/onebot_(\d+)\.json/) || [])[1]),
    data: readJsonFile(path.join(dir, f)),
  }));

  const used = new Set([5099, 3200]);
  const addPorts = (data) => {
    for (const s of data.networks?.httpServers || []) if (s.port) used.add(Number(s.port));
    for (const s of data.networks?.wsServers || []) if (s.port) used.add(Number(s.port));
  };

  const bot = configs.find((c) => c.uin === botUin);
  addPorts(bot.data);
  const summary = [];
  const botHttp = bot.data.networks?.httpServers?.[0];
  const botWs = bot.data.networks?.wsServers?.[0];
  summary.push(`机器人 ${botUin}：HTTP ${botHttp?.port || '?'} / WS ${botWs?.port || '?'}`);

  let changed = false;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  for (const c of configs) {
    if (c.uin === botUin) continue;
    let thisChanged = false;
    for (const key of ['httpServers', 'wsServers']) {
      const desired = key === 'httpServers' ? 3002 : 3003;
      for (const s of c.data.networks?.[key] || []) {
        const port = Number(s.port || 0);
        if (!port || used.has(port)) {
          let next = desired;
          while (used.has(next) || next === 5099 || next === 3200 || next === 3000 || next === 3001) next += 2;
          s.port = next;
          used.add(next);
          thisChanged = true;
        } else {
          used.add(port);
        }
      }
    }
    if (thisChanged) {
      fs.copyFileSync(c.file, `${c.file}.bak-${stamp}`);
      fs.writeFileSync(c.file, JSON.stringify(c.data, null, 2), 'utf8');
      changed = true;
      summary.push(`账号 ${c.uin} 端口冲突已调整：HTTP ${c.data.networks?.httpServers?.[0]?.port} / WS ${c.data.networks?.wsServers?.[0]?.port}`);
    } else {
      summary.push(`账号 ${c.uin}：HTTP ${c.data.networks?.httpServers?.[0]?.port} / WS ${c.data.networks?.wsServers?.[0]?.port}`);
    }
  }

  for (const s of summary) ok(s);
  if (changed) warn('端口有调整，SnowLuma 需要重启才能生效');
  return { changed, botFile };
}

function startSupervisorIfNeeded() {
  const pid = readPid(path.join(STATE_DIR, 'supervisor.pid'));
  if (isPidAlive(pid)) {
    ok(`守护进程在运行（PID ${pid}）`);
    return;
  }
  try {
    const p = spawn(process.execPath, [path.join(ROOT, 'src', 'supervisor.mjs')], {
      cwd: ROOT,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    p.unref();
    ok(`已启动守护进程（PID ${p.pid}）`);
  } catch (e) {
    fail(`启动守护失败：${e.message}`);
  }
}

function startSnowLumaIfNeeded(home) {
  return new Promise(async (resolve) => {
    if (await isPortOpen('127.0.0.1', 5099)) {
      ok('SnowLuma 在运行');
      resolve(true);
      return;
    }
    if (!home || !fs.existsSync(path.join(home, 'index.mjs'))) {
      fail('找不到 SnowLuma 安装目录（config.snowluma.homeDir）');
      resolve(false);
      return;
    }
    if (snowLumaProcessPids().length) {
      ok('SnowLuma 正在启动，等待端口就绪');
      resolve(true);
      return;
    }
    try {
      const p = spawn(process.execPath, ['index.mjs'], {
        cwd: home,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      p.unref();
      ok('SnowLuma 未运行，已启动');
    } catch (e) {
      fail(`启动 SnowLuma 失败：${e.message}`);
    }
    resolve(true);
  });
}

async function waitDashboard(ms = 90000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const res = await fetch(`${UI_URL}/api/state`, { signal: AbortSignal.timeout(2500) });
      if (res.ok) return await res.json();
    } catch {}
    await sleep(1500);
  }
  return null;
}

function openBrowser() {
  try {
    spawn('rundll32.exe', ['url.dll,FileProtocolHandler', UI_URL], { detached: true, stdio: 'ignore' });
  } catch {}
}

async function main() {
  console.log('==============================================');
  console.log(' QQ ↔ DSH 一键准备 / 自检');
  console.log('==============================================');

  step(1, '运行环境');
  const major = Number(process.versions.node.split('.')[0]);
  if (major >= 22) ok(`Node ${process.version}`);
  else fail(`Node ${process.version} 太旧，需要 ≥ 22`);

  const cfg = await ensureConfigInteractive();
  const dshExe = cfg.dsh?.exe || '';
  const dshAsar = path.join(path.dirname(dshExe), 'resources', 'app.asar');
  const snowHome = cfg.snowluma?.homeDir || '';
  if (fs.existsSync(dshExe)) ok(`DSH：${dshExe}`);
  else fail(`找不到 DSH：${dshExe}`);
  if (fs.existsSync(dshAsar)) ok('DSH 运行时（app.asar）存在');
  else fail(`找不到 DSH 运行时：${dshAsar}`);
  if (cfg.dsh?.patchFile && fs.existsSync(cfg.dsh.patchFile)) ok(`凭据补丁：${cfg.dsh.patchFile}`);
  else warn(`凭据补丁缺失：${cfg.dsh?.patchFile || '(未配置)'}，headless 可能报 MISSING_CREDENTIAL`);
  if (fs.existsSync(path.join(snowHome, 'index.mjs'))) ok(`SnowLuma：${snowHome}`);
  else fail(`找不到 SnowLuma：${snowHome}`);
  if (fs.existsSync(path.join(process.env.USERPROFILE || '', '.dsh', '.credentials.yaml'))) ok('DSH 账号凭据存在');
  else warn('没找到 ~/.dsh/.credentials.yaml（如果用的是 API Key 环境变量可忽略）');

  step(2, 'OneBot 端口');
  const ports = ensureOneBotPorts(cfg);

  step(3, '启动守护 / SnowLuma');
  startSupervisorIfNeeded();
  if (ports.changed) {
    try {
      fs.writeFileSync(path.join(STATE_DIR, 'restart-snowluma'), String(Date.now()), 'utf8');
      warn('端口有调整，已请求守护重启 SnowLuma');
    } catch {}
  }

  // 等 SnowLuma 端口（由守护拉起）
  let snowUp = false;
  for (let i = 0; i < 25; i++) {
    if (await isPortOpen('127.0.0.1', 5099)) {
      snowUp = true;
      break;
    }
    await sleep(1000);
  }
  if (snowUp) ok('SnowLuma 运行中');
  else warn('SnowLuma 还没启动（守护会继续处理）');

  step(4, '等待监视台');
  const state = await waitDashboard();
  if (!state) {
    fail('监视台没有起来（http://127.0.0.1:3200）');
    console.log('    查看日志：logs\\bridge-*.log');
    console.log('    手动启动：双击 start.cmd');
    console.log(`\n完成，但有 ${problems} 个问题需要处理。`);
    process.exit(1);
  }
  ok('监视台已上线：http://127.0.0.1:3200');

  step(5, '链路状态');
  const s = state.setup || {};
  const qq = s.qq || {};
  const snow = s.snowluma || {};
  const ob = s.onebot || {};
  if (s.dsh?.installed) ok('DSH 就绪'); else fail('DSH 未就绪');
  if (snow.running) ok('SnowLuma 运行中'); else warn('SnowLuma 未运行（守护会继续尝试）');
  if (qq.loggedIn) ok(`QQ 已登录：${qq.expected}${qq.nickname ? `（${qq.nickname}）` : ''}`);
  else warn(`QQ 还没登录：请用电脑登录 ${qq.expected}，登录后 10~30 秒会自动接通`);
  if (ob.connected) ok('OneBot 已连接，桥接正常');
  else if (qq.loggedIn) warn('QQ 已登录但 OneBot 还没连上：守护/一键修复会自动重启 SnowLuma');
  else warn('等待 QQ 登录后再建立 OneBot 连接');
  if (s.supervisor?.alive) ok(`守护进程：PID ${s.supervisor.pid}`);
  else warn('守护进程未运行');

  console.log('\n以后每次开机：');
  console.log('  1. 登录 Windows 和 QQ（电脑上你想接入 DSH 的账号）');
  console.log('  2. （可选）打开 DSH');
  console.log('  3. 双击「一键连接」，选择账号（监视台里也能随时切换账号）');
  console.log(`  4. 打开 ${UI_URL} 看右上角是否变绿`);
  console.log(`  5. 在 QQ 里发任务时带上口令「${s.trigger || cfg.behavior?.trigger || '任务开始'}」`);
  console.log('\n页面顶部有「一键修复」和账号切换，连不上时可以点它。');
  console.log(`\n自检完成：${problems === 0 ? '没有发现阻碍项' : `有 ${problems} 个问题需要处理`}`);

  if (!process.argv.includes('--no-open')) openBrowser();
  if (problems > 0) process.exitCode = 1;
}

main().catch((e) => {
  console.error(`准备脚本出错：${e?.stack || e}`);
  process.exit(1);
});
