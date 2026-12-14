#!/usr/bin/env node
/**
 * QQ ↔ DSH 守护脚本（supervisor）
 * ------------------------------------------------------------
 * 由一键连接启动后常驻，负责把整条链路保持在“可用”状态：
 *   1. 桥接进程没跑 → 拉起
 *   2. SnowLuma 没跑 → 拉起
 *   3. SnowLuma 在跑、机器人 QQ 已登录，但 OneBot 没起来
 *      （常见：那个号没登录、注入失效）→ 重启 SnowLuma 重新注入
 *   4. 机器人 QQ 还没登录 → 只等待，不折腾
 *
 * 用法：node src/supervisor.mjs
 * 由 一键连接.cmd / setup.cmd 启动，不放开机自启。
 */

import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { snowLumaProcessPids } from './snowluma-guard.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const LOG_DIR = path.join(ROOT, 'logs');
const STATE_DIR = path.join(ROOT, 'state');
const CFG = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
const BOT_UIN = Number(CFG.snowluma?.botUin || 0);
const SNOW_HOME = CFG.snowluma?.homeDir || '';
const UI_PORT = Number(CFG.ui?.port || 3200);
const TICK_MS = 10000;

fs.mkdirSync(LOG_DIR, { recursive: true });
fs.mkdirSync(STATE_DIR, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function dayKey() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}
function log(msg) {
  const line = `[${stamp()}] ${msg}`;
  console.log(line);
  try {
    fs.appendFileSync(path.join(LOG_DIR, `supervisor-${dayKey()}.log`), line + '\n', 'utf8');
  } catch {}
}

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

/** 读机器人账号的 OneBot HTTP 地址与 token */
function oneBotEndpoint() {
  try {
    const file = path.join(SNOW_HOME, 'config', `onebot_${BOT_UIN}.json`);
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    const http = (j.networks?.httpServers || [])[0];
    if (!http) return null;
    return {
      host: http.host || '127.0.0.1',
      port: http.port || 3000,
      path: http.path || '/',
      token: http.accessToken || '',
    };
  } catch {
    return null;
  }
}

async function oneBotLogin() {
  const ep = oneBotEndpoint();
  if (!ep) return null;
  try {
    const res = await fetch(new URL('get_login_info', `http://${ep.host}:${ep.port}${ep.path}`), {
      method: 'POST',
      headers: { Authorization: `Bearer ${ep.token}`, 'Content-Type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(5000),
    });
    const j = await res.json();
    if (j?.status === 'failed' || (j?.retcode !== undefined && j.retcode !== 0)) return null;
    return j.data || {};
  } catch {
    return null;
  }
}

async function bridgeAlive() {
  try {
    const res = await fetch(`http://127.0.0.1:${UI_PORT}/api/state`, { signal: AbortSignal.timeout(3000) });
    if (res.ok) return true;
  } catch {}
  return false;
}

async function snowAlive() {
  return isPortOpen('127.0.0.1', 5099);
}

/** 从 SnowLuma 当天日志判断机器人号当前是否处于登录会话中 */
function botSessionActive() {
  try {
    const file = path.join(SNOW_HOME, 'logs', `snowluma-${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}-${String(new Date().getDate()).padStart(2, '0')}.log`);
    if (!fs.existsSync(file)) return false;
    const size = fs.statSync(file).size;
    const start = Math.max(0, size - 400 * 1024);
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    let active = false;
    for (const line of buf.toString('utf8').split(/\r?\n/)) {
      if (line.includes(`session started: UIN=${BOT_UIN}`)) active = true;
      else if (line.includes(`session closed: UIN=${BOT_UIN}`)) active = false;
    }
    return active;
  } catch {
    return false;
  }
}

function startBridge() {
  try {
    const p = spawn(process.execPath, [path.join(ROOT, 'src', 'bridge.mjs')], {
      cwd: ROOT,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    p.unref();
    log(`桥接未运行，已启动（pid ${p.pid}）`);
  } catch (e) {
    log(`启动桥接失败：${e.message}`);
  }
}

function startSnowLuma() {
  if (!SNOW_HOME || !fs.existsSync(path.join(SNOW_HOME, 'index.mjs'))) {
    log(`SnowLuma 目录不存在：${SNOW_HOME}`);
    return;
  }
  const existing = snowLumaProcessPids();
  if (existing.length) {
    log(`SnowLuma 进程已存在（pid ${existing.join(',')}），不重复启动`);
    return;
  }
  try {
    const p = spawn(process.execPath, ['index.mjs'], {
      cwd: SNOW_HOME,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    p.unref();
    log(`SnowLuma 未运行，已启动（pid ${p.pid}）`);
  } catch (e) {
    log(`启动 SnowLuma 失败：${e.message}`);
  }
}

function findSnowLumaPid() {
  try {
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        '(Get-NetTCPConnection -LocalPort 5099 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess',
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 15000 },
    );
    const pid = Number(String(out).trim());
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

async function restartSnowLuma(reason) {
  const pid = findSnowLumaPid();
  const pids = new Set([pid, ...snowLumaProcessPids()].filter(Boolean));
  log(`重启 SnowLuma（原因：${reason}，pid=${[...pids].join(',') || '未知'}）`);
  for (const p of pids) {
    try { process.kill(p); } catch {}
  }
  if (pids.size) await sleep(2000);
  startSnowLuma();
  await sleep(12000);
}

async function main() {
  log(`守护启动：机器人 ${BOT_UIN}，SnowLuma=${SNOW_HOME}`);
  let failCount = 0;
  let lastRestartAt = 0;
  let lastWaitLog = 0;
  let lastHeartbeat = 0;
  let lastState = '';
  let snowDownSince = 0;
  let lastSnowWarn = 0;

  // 单实例保护
  const lockFile = path.join(STATE_DIR, 'supervisor.pid');
  try {
    if (fs.existsSync(lockFile)) {
      const oldPid = Number(fs.readFileSync(lockFile, 'utf8').trim());
      if (oldPid && oldPid !== process.pid) {
        try { process.kill(oldPid, 0); log(`已有一个守护在运行（PID ${oldPid}），本实例退出`); return; } catch {}
      }
    }
    fs.writeFileSync(lockFile, String(process.pid));
    process.on('exit', () => {
      try { if (Number(fs.readFileSync(lockFile, 'utf8').trim()) === process.pid) fs.unlinkSync(lockFile); } catch {}
    });
  } catch (e) {
    log(`单实例锁失败：${e.message}`);
  }

  for (;;) {
    try {
      // 控制台 / 准备脚本请求重启 SnowLuma
      const restartFlag = path.join(STATE_DIR, 'restart-snowluma');
      if (fs.existsSync(restartFlag)) {
        try { fs.unlinkSync(restartFlag); } catch {}
        await restartSnowLuma('控制台 / 准备脚本请求');
        failCount = 0;
        lastRestartAt = Date.now();
        await sleep(TICK_MS);
        continue;
      }

      // 先保证 SnowLuma 在跑：桥接自己不再拉起 SnowLuma（config.snowluma.autoStart=false），
      // 避免开机时两边同时拉起两个实例。
      if (!(await snowAlive())) {
        const existing = snowLumaProcessPids();
        if (existing.length) {
          if (!snowDownSince) snowDownSince = Date.now();
          if (Date.now() - snowDownSince > 60000) {
            await restartSnowLuma('SnowLuma 进程存在但端口 5099 未监听');
            snowDownSince = 0;
            lastRestartAt = Date.now();
          } else if (Date.now() - lastSnowWarn > 60000) {
            lastSnowWarn = Date.now();
            log(`SnowLuma 进程已存在（pid ${existing.join(',')}），等待端口 5099 就绪`);
          }
        } else {
          snowDownSince = 0;
          startSnowLuma();
        }
        failCount = 0;
        await sleep(TICK_MS);
        continue;
      }
      snowDownSince = 0;

      if (!(await bridgeAlive())) startBridge();

      const info = await oneBotLogin();
      if (info && info.user_id) {
        if (failCount > 0) log(`OneBot 已恢复：QQ ${info.user_id}（${info.nickname || ''}）`);
        failCount = 0;
        if (lastState !== 'ok') log(`链路正常：QQ ${info.user_id}（${info.nickname || ''}）`);
        lastState = 'ok';
        if (Date.now() - lastHeartbeat > 10 * 60 * 1000) {
          lastHeartbeat = Date.now();
          log('守护心跳：QQ 在线，OneBot 正常，桥接运行中');
        }
      } else {
        lastState = 'down';
        const active = botSessionActive();
        if (!active) {
          if (Date.now() - lastWaitLog > 5 * 60 * 1000) {
            lastWaitLog = Date.now();
            log(`等待 QQ ${BOT_UIN} 登录（SnowLuma 已运行，登录后会自动注入）`);
          }
        } else {
          failCount++;
          const cooldownOk = Date.now() - lastRestartAt > 120000;
          if (failCount >= 2 && cooldownOk) {
            await restartSnowLuma('QQ 已登录但 OneBot 未就绪');
            lastRestartAt = Date.now();
            failCount = 0;
          }
        }
      }
    } catch (e) {
      log(`守护循环异常：${e?.stack || e}`);
    }
    await sleep(TICK_MS);
  }
}

main().catch((e) => {
  log(`守护启动失败：${e?.stack || e}`);
  process.exit(1);
});
