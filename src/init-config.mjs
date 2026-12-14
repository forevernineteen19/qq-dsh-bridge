#!/usr/bin/env node
/**
 * 首次运行配置向导：引导填写 DSH / SnowLuma 路径与允许发命令的 QQ 号。
 * config.json 会写入本机，并且已被 .gitignore 忽略，不会进入仓库。
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CFG_PATH = path.join(ROOT, 'config.json');
const EXAMPLE_PATH = path.join(ROOT, 'config.example.json');
const BUILTIN_DEVICE_IDS = [2113929217, 2113929218, 2113929219];

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

function detectDshExe() {
  const candidates = [];
  try {
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-Command', "Get-CimInstance Win32_Process -Filter \"Name='DeepSeek Harness.exe'\" | Select-Object -First 1 -ExpandProperty ExecutablePath"],
      { encoding: 'utf8', windowsHide: true, timeout: 15000 },
    );
    const p = String(out).trim();
    if (p && fs.existsSync(p)) candidates.push(p);
  } catch {}
  const env = process.env;
  const guesses = [
    path.join(env.LOCALAPPDATA || '', 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe'),
    path.join(env.ProgramFiles || '', 'DeepSeek Harness', 'DeepSeek Harness.exe'),
    path.join(env['ProgramFiles(x86)'] || '', 'DeepSeek Harness', 'DeepSeek Harness.exe'),
  ];
  for (const g of guesses) {
    if (g && fs.existsSync(g) && !candidates.includes(g)) candidates.push(g);
  }
  return candidates[0] || '';
}

function detectSnowLumaDirs() {
  const dirs = [];
  const roots = [path.join(process.env.USERPROFILE || '', 'Downloads'), path.join(process.env.USERPROFILE || '', 'Desktop')];
  for (const root of roots) {
    let entries = [];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (!/^snowluma/i.test(e.name)) continue;
      const p = path.join(root, e.name);
      if (fs.existsSync(path.join(p, 'index.mjs'))) {
        try { dirs.push({ p, t: fs.statSync(p).mtimeMs }); } catch {}
      }
    }
  }
  dirs.sort((a, b) => b.t - a.t);
  return [...new Set(dirs.map((d) => d.p))];
}

async function main() {
  if (fs.existsSync(CFG_PATH)) return readJson(CFG_PATH);
  if (!process.stdin.isTTY) {
    throw new Error('还没有 config.json。请先在交互终端里运行 一键连接.cmd 或 setup.cmd，或手动复制 config.example.json 为 config.json 并填写。');
  }

  console.log('==============================================');
  console.log(' 首次运行：配置向导');
  console.log('==============================================\n');
  console.log('请准备：');
  console.log('  1) 已安装的 DeepSeek Harness 桌面版');
  console.log('  2) 已安装的 SnowLuma（提供 QQ 的 OneBot 接口）');
  console.log('  3) 你用来发命令的 QQ 号（可以是你自己的另一个号）');
  console.log('');

  const template = fs.existsSync(EXAMPLE_PATH) ? readJson(EXAMPLE_PATH) : {};
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = async (q, def = '') => {
    const suffix = def ? ` [${def}]` : '';
    const ans = (await rl.question(`${q}${suffix}: `)).trim();
    return ans || def;
  };
  const cleanPath = (s) => s.trim().replace(/^"|"$/g, '');
  const askExisting = async (q, def, check, hint) => {
    for (;;) {
      const p = cleanPath(await ask(q, def));
      if (p && fs.existsSync(p) && check(p)) return p;
      console.log(`  ✗ 路径无效：${p || '（空）'}${hint ? `（${hint}）` : ''}`);
    }
  };

  let dshExe = detectDshExe();
  if (!dshExe) console.log('没有自动检测到正在运行的 DSH，需要手动输入路径。');
  dshExe = await askExisting(
    'DeepSeek Harness.exe 的完整路径',
    dshExe,
    (p) => p.toLowerCase().endsWith('.exe'),
    '例如 C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe',
  );

  const dshDir = path.dirname(dshExe);
  let cliPath = path.join(dshDir, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
  if (!fs.existsSync(path.join(dshDir, 'resources', 'app.asar'))) {
    console.log('没有在 DSH 目录下找到 resources\\app.asar，需要手动输入 CLI 路径。');
    cliPath = cleanPath(await ask('DSH CLI（headless 入口 bin.js）完整路径', cliPath));
  }

  const snowDirs = detectSnowLumaDirs();
  if (snowDirs.length) console.log('检测到 SnowLuma：' + snowDirs[0]);
  else console.log('没有在 Downloads / Desktop 检测到 SnowLuma，需要手动输入它的目录。');
  const snowHome = await askExisting(
    'SnowLuma 安装目录（含 index.mjs）',
    snowDirs[0] || '',
    (p) => fs.existsSync(path.join(p, 'index.mjs')),
    '例如 C:\\Tools\\SnowLuma-v1.14.20-win-x64',
  );

  const ownerRaw = await ask('允许发命令的 QQ 号（多个用逗号分隔，可留空；之后也能在 config.json 里加）', '');
  const owners = new Set(BUILTIN_DEVICE_IDS);
  for (const m of ownerRaw.match(/\d{5,12}/g) || []) owners.add(Number(m));

  const cfg = {
    snowluma: {
      homeDir: snowHome,
      botUin: 0,
      autoStart: false,
    },
    dsh: {
      exe: dshExe,
      cli: cliPath,
      profile: template.dsh?.profile || 'headless',
      patchFile: 'config\\cred-enable.yml',
      permissionMode: template.dsh?.permissionMode || 'danger-full-access',
      taskTimeoutMs: template.dsh?.taskTimeoutMs || 1800000,
    },
    access: {
      owners: [...owners],
      groups: [],
      groupPrefix: '',
    },
    behavior: template.behavior || {
      ack: true,
      trigger: '任务开始',
      progressEveryMs: 300000,
      progressMax: 3,
      maxQueuePerChat: 3,
      maxConcurrentTasks: 2,
      ignoreOlderThanSec: 300,
    },
    ui: template.ui || { enabled: true, host: '127.0.0.1', port: 3200 },
    workRoot: 'work',
  };

  fs.writeFileSync(CFG_PATH, JSON.stringify(cfg, null, 2), 'utf8');
  rl.close();

  console.log('');
  console.log(`已写入配置：${CFG_PATH}`);
  if (!ownerRaw) {
    console.log('提示：access.owners 目前只包含 QQ 内置设备号。连接时如果本机还有别的 QQ 号，会自动补进白名单；');
    console.log('      也可以之后手动把“你用来发命令的 QQ 号”加到 access.owners。');
  }
  console.log('');
  return cfg;
}

let cache = null;

export async function ensureConfigInteractive() {
  if (!cache) cache = await main();
  return cache;
}

if (process.argv[1] && process.argv[1].endsWith('init-config.mjs')) {
  ensureConfigInteractive().catch((e) => {
    console.error(String(e.message || e));
    process.exit(1);
  });
}
