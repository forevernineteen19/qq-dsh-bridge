#!/usr/bin/env node
/**
 * 一键连接：选一个 QQ 账号，把它接到 DSH，并打开监视台
 * ------------------------------------------------------------
 * 双击「一键连接.cmd」会运行本脚本。
 *
 * 用法：
 *   node src/connect.mjs                 交互选择账号
 *   node src/connect.mjs --uin 123456789 直接指定账号
 *   node src/connect.mjs --no-open       不自动打开浏览器
 *
 * 它做的事：
 *   1. 整理所有账号的 OneBot 端口，避免冲突
 *   2. 启动 SnowLuma（没运行的话）并等待 QQ 注入
 *   3. 探测本机已登录的 QQ 号，列出账号让你选
 *   4. 写入选中的账号，更新白名单
 *   5. 重启守护/桥接，等待监视台上线
 */

import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import readline from 'node:readline/promises';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  readJsonFile,
  listOneBotAccounts,
  normalizeOneBotPorts,
  probeOneBotAccount,
  allowOtherAccounts,
} from './accounts.mjs';
import { snowLumaProcessPids } from './snowluma-guard.mjs';
import { ensureConfigInteractive } from './init-config.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CFG_PATH = path.join(ROOT, 'config.json');
const UI_URL = 'http://127.0.0.1:3200';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const args = process.argv.slice(2);
let uinArg = 0;
let noOpen = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--uin') uinArg = Number(args[++i] || 0);
  else if (args[i].startsWith('--uin=')) uinArg = Number(args[i].slice(6));
  else if (args[i] === '--no-open') noOpen = true;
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

async function waitPort(ms = 60000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await isPortOpen('127.0.0.1', 5099)) return true;
    await sleep(700);
  }
  return false;
}

function startSnowLuma(home) {
  spawn(process.execPath, ['index.mjs'], {
    cwd: home,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  }).unref();
}

async function killSnowLuma() {
  const pids = new Set([findPidByPort(5099), ...snowLumaProcessPids()].filter(Boolean));
  for (const pid of pids) {
    try { process.kill(pid); } catch {}
  }
  if (pids.size) await sleep(1500);
  return pids.size;
}

function writeJsonAtomic(file, obj) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

async function waitDashboardFor(uin, ms = 90000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const res = await fetch(`${UI_URL}/api/state`, { signal: AbortSignal.timeout(2000) });
      const j = await res.json();
      if (Number(j.setup?.qq?.expected) === Number(uin)) return j;
    } catch {}
    await sleep(1000);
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
  console.log(' QQ ↔ DSH 一键连接');
  console.log('==============================================\n');

  const cfg = await ensureConfigInteractive();
  const home = cfg.snowluma?.homeDir;
  if (!home || !fs.existsSync(path.join(home, 'index.mjs'))) {
    console.log(`找不到 SnowLuma：${home}`);
    process.exit(1);
  }

  console.log('1. 整理 OneBot 端口…');
  let norm = normalizeOneBotPorts(home, uinArg || cfg.snowluma.botUin);
  for (const c of norm.changes) console.log(`   - ${c}`);
  if (!norm.changed) console.log('   - 端口没有冲突');

  console.log('2. 启动 SnowLuma 并等待 QQ 注入…');
  let startedSnow = false;
  const snowExistedBefore = (await isPortOpen('127.0.0.1', 5099)) || snowLumaProcessPids().length > 0;
  if (!(await isPortOpen('127.0.0.1', 5099))) {
    if (snowLumaProcessPids().length) {
      await waitPort(30000);
    } else {
      startSnowLuma(home);
      startedSnow = true;
      await waitPort(60000);
    }
  }
  if (!(await isPortOpen('127.0.0.1', 5099))) {
    console.log('   SnowLuma 没有起来，检查它的日志和 config.snowluma.homeDir。');
    process.exit(1);
  }

  // 已经在运行的 SnowLuma 需要重启才能应用新的端口
  if (norm.changed && snowExistedBefore) {
    console.log('   端口有改动，重启 SnowLuma…');
    await killSnowLuma();
    startSnowLuma(home);
    startedSnow = true;
    if (!(await waitPort(60000))) {
      console.log('   SnowLuma 重启后没有起来。');
      process.exit(1);
    }
  }

  // 新登录的账号可能会稍后才生成 onebot 配置
  let accounts = listOneBotAccounts(home);
  const t0 = Date.now();
  while (!accounts.length && Date.now() - t0 < 30000) {
    await sleep(1500);
    accounts = listOneBotAccounts(home);
  }
  if (!accounts.length) {
    console.log('   还没找到 onebot_<QQ号>.json。请先登录一次 QQ（SnowLuma 会自动生成），再重新运行。');
    if (startedSnow) await killSnowLuma();
    process.exit(1);
  }

  norm = normalizeOneBotPorts(home, uinArg || cfg.snowluma.botUin);
  if (norm.changed) {
    console.log('   检测到新的端口冲突，重启 SnowLuma…');
    await killSnowLuma();
    startSnowLuma(home);
    startedSnow = true;
    if (!(await waitPort(60000))) {
      console.log('   SnowLuma 重启后没有起来。');
      process.exit(1);
    }
  }
  accounts = listOneBotAccounts(home);

  console.log('3. 探测已登录的 QQ 账号…');
  let probes = [];
  for (let i = 0; i < 20; i++) {
    probes = await Promise.all(
      accounts.map(async (a) => ({ ...a, ...(await probeOneBotAccount(a, 2000)) })),
    );
    const onlineCount = probes.filter((p) => p.online).length;
    if (onlineCount > 0) break;
    await sleep(1000);
  }
  await sleep(500);

  console.log('\n本机配置过的 QQ 账号：');
  const defaultUin = Number(uinArg || cfg.snowluma.botUin || probes.find((p) => p.online)?.uin || probes[0].uin);
  probes.forEach((p, idx) => {
    const mark = Number(p.uin) === defaultUin ? '  ← 当前' : '';
    console.log(
      `  ${idx + 1}) ${p.uin}  ${p.nickname || '（未登录/无昵称）'}  ${p.online ? '在线' : '未检测到登录'}${mark}`,
    );
  });
  console.log('');

  let selected = 0;
  if (uinArg) {
    if (!accounts.some((a) => Number(a.uin) === uinArg)) {
      console.log(`找不到账号 ${uinArg} 的 OneBot 配置。`);
      if (startedSnow) await killSnowLuma();
      process.exit(1);
    }
    selected = uinArg;
  } else if (accounts.length === 1) {
    selected = accounts[0].uin;
    console.log(`只有一个账号，自动选择 ${selected}。`);
  } else if (!process.stdin.isTTY) {
    selected = defaultUin;
    console.log(`非交互终端，默认使用 ${selected}。`);
  } else {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    for (;;) {
      const defIndex = Math.max(0, probes.findIndex((p) => Number(p.uin) === Number(defaultUin)));
      const answer = (await rl.question(`请输入要连接的账号序号（回车=当前 ${defaultUin}，q=取消）：`)).trim();
      if (answer.toLowerCase() === 'q') {
        rl.close();
        console.log('已取消。');
        if (startedSnow) await killSnowLuma();
        process.exit(0);
      }
      const idx = answer === '' ? defIndex : Number(answer) - 1;
      if (Number.isInteger(idx) && idx >= 0 && idx < probes.length) {
        selected = probes[idx].uin;
        break;
      }
      console.log('序号无效，请重新输入。');
    }
    rl.close();
  }

  if (!selected) {
    console.log('没有选择账号。');
    if (startedSnow) await killSnowLuma();
    process.exit(1);
  }

  const chosen = probes.find((p) => Number(p.uin) === Number(selected));
  console.log(`\n4. 保存选择：${selected}${chosen?.nickname ? `（${chosen.nickname}）` : ''}`);
  const raw = readJsonFile(CFG_PATH);
  raw.snowluma.botUin = Number(selected);
  const owners = allowOtherAccounts(raw, accounts, selected);
  writeJsonAtomic(CFG_PATH, raw);
  console.log(`   白名单：${owners.join(', ')}`);

  console.log('5. 重启守护/桥接并等待监视台…');
  spawn(process.execPath, [path.join(ROOT, 'src', 'restart-stack.mjs')], {
    cwd: ROOT,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  }).unref();

  const state = await waitDashboardFor(selected);
  if (!state) {
    console.log('   监视台没起来，看 logs\\bridge-*.log；也可以双击 setup.cmd 自检。');
    process.exit(1);
  }

  const qq = state.setup?.qq || {};
  console.log('\n==============================================');
  if (qq.loggedIn) {
    console.log(` 已连接：QQ ${qq.expected}${qq.nickname ? `（${qq.nickname}）` : ''}`);
  } else {
    console.log(` 已选择 QQ ${qq.expected}，但当前没有检测到登录。`);
    console.log(' 请在电脑上登录这个 QQ，登录后 10~30 秒会自动连上。');
  }
  console.log(` 监视台：${UI_URL}`);
  console.log(` 发任务时带口令「${state.setup?.trigger || cfg.behavior?.trigger || '任务开始'}」`);
  console.log('==============================================\n');

  if (!noOpen) openBrowser();
}

main().catch((e) => {
  console.error(`连接失败：${e?.stack || e}`);
  process.exit(1);
});
