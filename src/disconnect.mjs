#!/usr/bin/env node
/**
 * 一键断开：停止守护、桥接和 SnowLuma，释放电脑资源（不会删除配置）
 * 用法：node src/disconnect.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { snowLumaProcessPids } from './snowluma-guard.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const STATE_DIR = path.join(ROOT, 'state');

function readPid(file) {
  try {
    const n = Number(fs.readFileSync(file, 'utf8').trim());
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

function findPids(pattern) {
  try {
    const ps = `$root = $env:QQ_BRIDGE_ROOT; Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like "*$root*" -and $_.CommandLine -match '${pattern}' } | ForEach-Object { $_.ProcessId }`;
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

function kill(pid, name) {
  if (!pid) return;
  try {
    process.kill(pid);
    console.log(`  已停止 ${name}（PID ${pid}）`);
  } catch {}
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const sup = new Set([readPid(path.join(STATE_DIR, 'supervisor.pid')), ...findPids('supervisor\\.mjs')].filter(Boolean));
const bridge = new Set([readPid(path.join(STATE_DIR, 'bridge.pid')), ...findPids('bridge\\.mjs')].filter(Boolean));
const snow = new Set([findPidByPort(5099), ...snowLumaProcessPids()].filter(Boolean));

console.log('正在断开 QQ ↔ DSH…');
for (const pid of sup) kill(pid, '守护');
await sleep(400);
for (const pid of bridge) kill(pid, '桥接');
await sleep(600);
for (const pid of snow) kill(pid, 'SnowLuma');
try {
  fs.rmSync(path.join(STATE_DIR, 'bridge.pid'), { force: true });
  fs.rmSync(path.join(STATE_DIR, 'supervisor.pid'), { force: true });
} catch {}
console.log('已断开。配置和账号选择都保留，下次双击「一键连接」即可恢复。');
