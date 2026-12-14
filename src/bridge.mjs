#!/usr/bin/env node
/**
 * QQ ↔ DeepSeek Harness 桥接服务
 * ------------------------------------------------------------
 * 作用：把 QQ（通过 SnowLuma 的 OneBot v11 接口）收到的私聊消息，
 *       交给本机 DSH 的 headless 模式执行；执行完成后把文字结果和
 *       outbox/ 里的文件发回 QQ。
 *
 * 只依赖 Node 内置模块（Node >= 22），不需要 npm install。
 *
 * 用法：
 *   node src/bridge.mjs           启动桥接（前台）
 *   node src/bridge.mjs selftest  自检：跑一个 DSH 小任务并把结果发到机器人自己
 *   node src/bridge.mjs check     只检查 SnowLuma / 配置是否就绪
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { snowLumaProcessPids } from './snowluma-guard.mjs';
import { listOneBotAccounts, probeOneBotAccount, readJsonFile, allowOtherAccounts } from './accounts.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CONFIG_PATH = path.join(ROOT, 'config.json');
const LOG_DIR = path.join(ROOT, 'logs');
const STATE_DIR = path.join(ROOT, 'state');
const SESSION_FILE = path.join(STATE_DIR, 'sessions.json');
const HISTORY_FILE = path.join(STATE_DIR, 'history.json');
const DASHBOARD_FILE = path.join(__dirname, 'dashboard.html');

// ---------------------------------------------------------------- 小工具

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 判断本机端口是否在监听 */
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

/** 重启 SnowLuma：让它重新注入当前已登录的 QQ（修复 OneBot 未就绪） */
async function restartSnowLumaProcess(cfg) {
  const home = cfg.snowluma?.homeDir;
  if (!home || !fs.existsSync(path.join(home, 'index.mjs'))) {
    throw new Error(`SnowLuma 目录不存在：${home}`);
  }
  const pid = findPidByPort(5099);
  const pids = new Set([pid, ...snowLumaProcessPids()].filter(Boolean));
  for (const p of pids) {
    try { process.kill(p); } catch {}
  }
  if (pids.size) await sleep(2000);
  const p = spawn(process.execPath, ['index.mjs'], {
    cwd: home,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  p.unref();
  await sleep(8000);
}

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

class Log {
  constructor(prefix = 'bridge') {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    this.prefix = prefix;
    this.day = dayKey();
    this.file = path.join(LOG_DIR, `${prefix}-${this.day}.log`);
  }
  _rotate() {
    const d = dayKey();
    if (d !== this.day) {
      this.day = d;
      this.file = path.join(LOG_DIR, `${this.prefix}-${d}.log`);
    }
  }
  _write(level, msg) {
    this._rotate();
    const line = `[${stamp()}] ${level} ${msg}`;
    console.log(line);
    try {
      fs.appendFileSync(this.file, line + '\n', 'utf8');
    } catch {}
  }
  info(m) { this._write('INFO ', m); }
  warn(m) { this._write('WARN ', m); }
  error(m) { this._write('ERROR', m); }
  debug(m) { this._write('DEBUG', m); }
}

const log = new Log();

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function safeName(s) {
  return String(s).replace(/[\\/:*?"<>|]/g, '-').slice(0, 80);
}

function humanDuration(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分钟`;
  return `${Math.floor(m / 60)} 小时 ${m % 60} 分`;
}

/** 把 Markdown 粗略转成适合手机 QQ 的纯文本 */
function toPlain(input) {
  if (!input) return '';
  return String(input)
    .replace(/\r\n/g, '\n')
    .replace(/```[a-zA-Z0-9_-]*\n?/g, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1（$2）')
    .replace(/^\s*[-*+]\s+/gm, '· ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 按段落切分长文本，避免 QQ 单条消息过长 */
function chunkText(text, size = 1200) {
  const t = String(text || '').trim();
  if (!t) return [];
  if (t.length <= size) return [t];
  const chunks = [];
  let rest = t;
  while (rest.length > 0 && chunks.length < 8) {
    if (rest.length <= size) {
      chunks.push(rest);
      break;
    }
    let cut = rest.lastIndexOf('\n', size);
    if (cut < size * 0.5) cut = rest.lastIndexOf('。', size);
    if (cut < size * 0.5) cut = size;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push('…（内容过长已截断）');
  return chunks;
}

function listFilesRecursive(dir) {
  const out = [];
  const walk = (d) => {
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.push(p);
    }
  };
  walk(dir);
  return out;
}

function truncate(s, n) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
}

/** 把一次工具调用压成一句人能看懂的话 */
function toolInputSummary(name, input) {
  const i = input && typeof input === 'object' ? input : {};
  switch (name) {
    case 'pwsh':
    case 'bash':
      return truncate(i.description || i.command || '', 120);
    case 'read':
    case 'write':
    case 'edit':
      return truncate(i.file_path || i.path || '', 120);
    case 'glob':
    case 'grep':
      return truncate([i.pattern, i.path].filter(Boolean).join(' @ '), 120);
    case 'web_search':
      return truncate(Array.isArray(i.queries) ? i.queries.join(' / ') : i.query || '', 120);
    case 'web_fetch':
      return truncate(i.url || '', 120);
    case 'todo_write':
      return truncate((i.todos || []).map((t) => t.content).slice(0, 3).join('；'), 120);
    case 'subagent':
    case 'subagent_fork':
      return truncate(i.description || i.prompt || '', 120);
    default:
      return truncate(JSON.stringify(i), 100);
  }
}

function friendlyTool(name) {
  const map = {
    pwsh: '执行命令',
    bash: '执行命令',
    read: '读文件',
    write: '写文件',
    edit: '改文件',
    glob: '找文件',
    grep: '搜内容',
    web_search: '搜索资料',
    web_fetch: '打开网页',
    todo_write: '整理步骤',
    subagent: '分派子任务',
    subagent_fork: '分派子任务',
    skill: '加载技能',
    present: '整理成品',
    ask_user_question: '准备提问',
  };
  return map[name] || name;
}

/** 从 tool_result 事件里抽取一句可展示的结果摘要 */
function extractToolResultText(ev) {
  const r = ev?.message?.content ?? ev?.result ?? ev?.output ?? '';
  let text = '';
  if (typeof r === 'string') text = r;
  else if (Array.isArray(r)) text = r.map((c) => (typeof c === 'string' ? c : c?.text || '')).join(' ');
  else if (r && typeof r === 'object') text = JSON.stringify(r);
  return truncate(text, 160);
}

/** 把 DSH 的 --json 事件变成监视台的一条时间线 */
function normalizeEvent(ev) {
  if (!ev || !ev.type) return null;
  const at = Date.now();
  switch (ev.type) {
    case 'tool_call': {
      const name = ev.tool || ev.name || 'tool';
      let input = ev.input ?? ev.arguments ?? {};
      if (typeof input === 'string') {
        try { input = JSON.parse(input); } catch {}
      }
      return { kind: 'tool', tool: name, text: toolInputSummary(name, input), at };
    }
    case 'tool_result': {
      const isError = !!(ev.isError || ev.error || ev.status === 'error');
      const text = extractToolResultText(ev);
      return { kind: isError ? 'error' : 'result', tool: ev.tool || '', text, at };
    }
    case 'text':
      return { kind: 'say', text: truncate(ev.text, 220), at };
    case 'thinking':
      return null;
    case 'status': {
      if (ev.phase === 'turn_end') {
        const reason = ev.reason?.kind || '';
        return { kind: 'status', text: `回合结束：${reason}`, at };
      }
      return null;
    }
    case 'error':
      return { kind: 'error', text: truncate(ev.message || JSON.stringify(ev), 220), at };
    default:
      return null;
  }
}


// ---------------------------------------------------------------- 配置

const DEFAULT_CONFIG = {
  snowluma: {
    homeDir: '',
    botUin: 0,
    autoStart: false,
  },
  dsh: {
    exe: '',
    cli: '',
    profile: 'headless',
    patchFile: 'config\\cred-enable.yml',
    permissionMode: 'danger-full-access',
    taskTimeoutMs: 1800000,
  },
  access: {
    // 允许发命令的 QQ 号；也可以用另一个号给自己发任务
    owners: [],
    // 允许的群号（空数组 = 不响应群聊）
    groups: [],
    // 群里需要 @机器人 或以这个前缀开头
    groupPrefix: '',
  },
  behavior: {
    ack: true,
    trigger: '任务开始',
    progressEveryMs: 300000,
    progressMax: 3,
    maxQueuePerChat: 3,
    maxConcurrentTasks: 2,
    ignoreOlderThanSec: 300,
  },
  ui: {
    enabled: true,
    host: '127.0.0.1',
    port: 3200,
  },
  workRoot: 'work',
};

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    throw new Error(`找不到 ${CONFIG_PATH}。请先运行 setup.cmd 或 一键连接.cmd 完成首次配置。`);
  }
  const cfg = readJson(CONFIG_PATH, {});
  const merged = {
    ...DEFAULT_CONFIG,
    ...cfg,
    snowluma: { ...DEFAULT_CONFIG.snowluma, ...(cfg.snowluma || {}) },
    dsh: { ...DEFAULT_CONFIG.dsh, ...(cfg.dsh || {}) },
    access: { ...DEFAULT_CONFIG.access, ...(cfg.access || {}) },
    behavior: { ...DEFAULT_CONFIG.behavior, ...(cfg.behavior || {}) },
    ui: { ...DEFAULT_CONFIG.ui, ...(cfg.ui || {}) },
  };
  if (merged.dsh.patchFile) {
    merged.dsh.patchFile = path.isAbsolute(merged.dsh.patchFile)
      ? merged.dsh.patchFile
      : path.resolve(ROOT, merged.dsh.patchFile);
  }
  merged.workRoot = path.isAbsolute(merged.workRoot) ? merged.workRoot : path.resolve(ROOT, merged.workRoot);
  fs.mkdirSync(merged.workRoot, { recursive: true });
  return merged;
}

/**
 * 从 SnowLuma 的 onebot_<uin>.json 读取 HTTP / WS 地址与各自的 token。
 * SnowLuma 会给每个账号单独一份配置，HTTP 与 WS 的 accessToken 通常不同。
 */
function discoverOneBot(cfg) {
  const home = cfg.snowluma?.homeDir;
  const uin = cfg.snowluma?.botUin;
  const fallback = {
    wsUrl: 'ws://127.0.0.1:3001',
    wsToken: '',
    httpUrl: 'http://127.0.0.1:3000',
    httpToken: '',
  };
  if (!home || !uin) return fallback;
  const file = path.join(home, 'config', `onebot_${uin}.json`);
  if (!fs.existsSync(file)) {
    log.warn(`找不到 ${file}，使用默认 OneBot 地址`);
    return fallback;
  }
  try {
    const j = readJson(file, {});
    const http = (j.networks?.httpServers || [])[0];
    const ws = (j.networks?.wsServers || [])[0];
    return {
      wsUrl: ws ? `ws://${ws.host || '127.0.0.1'}:${ws.port || 3001}${ws.path || '/'}` : fallback.wsUrl,
      wsToken: ws?.accessToken || '',
      httpUrl: http ? `http://${http.host || '127.0.0.1'}:${http.port || 3000}${http.path || '/'}` : fallback.httpUrl,
      httpToken: http?.accessToken || '',
    };
  } catch (e) {
    log.warn(`解析 ${file} 失败：${e.message}`);
    return fallback;
  }
}

// ---------------------------------------------------------------- OneBot 客户端

class OneBot {
  constructor(opts) {
    this.wsUrl = opts.wsUrl;
    this.wsToken = opts.wsToken;
    this.httpUrl = opts.httpUrl;
    this.httpToken = opts.httpToken;
    this.selfId = 0;
    this.nickname = '';
    this.ws = null;
    this.lastEventAt = 0;
    this.connected = false;
    this.onEvent = opts.onEvent || (async () => {});
    this.onReady = opts.onReady || (() => {});
    this.retry = 0;
    this.stopped = false;
  }

  connect() {
    if (this.stopped) return;
    let url;
    try {
      url = new URL(this.wsUrl);
      url.searchParams.set('access_token', this.wsToken);
    } catch (e) {
      log.error(`OneBot WS 地址无效：${this.wsUrl}`);
      return;
    }
    log.info(`连接 OneBot WS：${this.wsUrl}`);
    try {
      this.ws = new WebSocket(url);
    } catch (e) {
      log.error(`创建 WebSocket 失败：${e.message}`);
      this.scheduleReconnect();
      return;
    }
    this.ws.addEventListener('open', () => {
      this.connected = true;
      this.retry = 0;
      this.lastEventAt = Date.now();
      log.info('OneBot WS 已连接');
      Promise.resolve(this.onReady()).catch(() => {});
    });
    this.ws.addEventListener('message', (e) => this._onRaw(e.data));
    this.ws.addEventListener('close', (e) => {
      this.connected = false;
      log.warn(`OneBot WS 断开（code=${e.code}）`);
      this.scheduleReconnect();
    });
    this.ws.addEventListener('error', () => {
      // close 事件会紧随其后，这里只记录
      log.warn('OneBot WS 错误');
    });
  }

  scheduleReconnect() {
    if (this.stopped) return;
    this.retry = Math.min(this.retry + 1, 6);
    const delay = Math.min(30000, 2000 * Math.pow(2, this.retry - 1));
    setTimeout(() => this.connect(), delay);
  }

  _onRaw(data) {
    this.lastEventAt = Date.now();
    let ev;
    try {
      ev = JSON.parse(String(data));
    } catch {
      return;
    }
    if (ev?.post_type === 'meta_event') {
      if (ev.self_id) this.selfId = ev.self_id;
      return;
    }
    if (ev?.self_id && !this.selfId) this.selfId = ev.self_id;
    Promise.resolve(this.onEvent(ev)).catch((e) => log.error(`事件处理异常：${e?.stack || e}`));
  }

  async call(action, params = {}, timeoutMs = 30000) {
    const url = new URL(action, this.httpUrl);
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.httpToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new Error(`${action} 连接失败：${e.message}`);
    }
    const raw = await res.text();
    let j;
    try {
      j = JSON.parse(raw);
    } catch {
      throw new Error(`${action} 返回非 JSON（HTTP ${res.status}）：${raw.slice(0, 200)}`);
    }
    if (j.status === 'failed' || (j.retcode !== undefined && j.retcode !== 0)) {
      throw new Error(`${action} 失败(${j.retcode}): ${j.wording || j.message || '未知错误'}`);
    }
    return j.data;
  }

  async sendText(kind, id, text) {
    const chunks = chunkText(toPlain(text));
    if (!chunks.length) return;
    for (const chunk of chunks) {
      const action = kind === 'group' ? 'send_group_msg' : 'send_private_msg';
      const key = kind === 'group' ? 'group_id' : 'user_id';
      await this.call(action, { [key]: id, message: [{ type: 'text', data: { text: chunk } }] });
      await sleep(250);
    }
  }

  async sendFile(kind, id, filePath, name) {
    const action = kind === 'group' ? 'upload_group_file' : 'upload_private_file';
    const key = kind === 'group' ? 'group_id' : 'user_id';
    await this.call(action, { [key]: id, file: filePath, name: name || path.basename(filePath) }, 180000);
  }

  async getLoginInfo() {
    return this.call('get_login_info', {}, 8000);
  }
}

// ---------------------------------------------------------------- DSH 运行器

/**
 * 用 headless 模式跑一次 DSH 任务。
 * 返回 { code, text, sessionId, stderr, timedOut, errorEvent }
 */
function runDsh(cfg, { cwd, prompt, sessionId, onSession, onSpawn, onEvent }) {
  return new Promise((resolve) => {
    // 注意顺序：--patch 是 dsh 启动器的参数，必须放在 --json 之前，
    // 否则会被当成 headless 应用的参数而报 unknown option。
    const args = [cfg.dsh.cli, '--profile', cfg.dsh.profile];
    if (cfg.dsh.patchFile && fs.existsSync(cfg.dsh.patchFile)) {
      args.push('--patch', cfg.dsh.patchFile);
    }
    args.push('--json');
    if (sessionId) args.push('--session-id', sessionId);
    args.push(prompt);

    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_PERMISSION_MODE: cfg.dsh.permissionMode };
    // 避免把当前桌面会话的环境带进子进程
    for (const k of ['DSH_SESSION_ID', 'DSH_WEB_URL', 'DSH_PROFILE', 'DSH_PROFILE_DIR', 'DSH_SHELL', 'DSH_TOOLS_MODE']) {
      delete env[k];
    }

    let child;
    try {
      child = spawn(cfg.dsh.exe, args, { cwd, env, windowsHide: true });
    } catch (e) {
      resolve({ code: -1, text: '', sessionId: sessionId || null, stderr: String(e.message), timedOut: false });
      return;
    }
    onSpawn?.(child);

    let buf = '';
    let stderr = '';
    let finalText = '';
    let lastText = '';
    let sid = sessionId || null;
    let errorEvent = null;
    let timedOut = false;

    const handleLine = (line) => {
      const s = line.trim();
      if (!s) return;
      let ev;
      try {
        ev = JSON.parse(s);
      } catch {
        return;
      }
      switch (ev.type) {
        case 'session':
          sid = ev.sessionId || sid;
          if (sid) onSession?.(sid);
          break;
        case 'text':
          if (ev.text) lastText = ev.text;
          break;
        case 'final':
          if (typeof ev.text === 'string') finalText = ev.text;
          break;
        case 'error':
          errorEvent = ev;
          break;
        default:
          break;
      }
      // 把每个事件都交给上层做实时监视（UI）
      try {
        onEvent?.(ev);
      } catch {}
    };

    child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        handleLine(line);
      }
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8');
      if (stderr.length > 200000) stderr = stderr.slice(-100000);
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
      } catch {}
    }, cfg.dsh.taskTimeoutMs);

    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: -1, text: '', sessionId: sid, stderr: stderr + '\n' + e.message, timedOut: false });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (buf.trim()) handleLine(buf);
      resolve({
        code: timedOut ? -2 : code ?? -1,
        text: finalText || lastText || '',
        sessionId: sid,
        stderr,
        timedOut,
        errorEvent,
      });
    });
  });
}

// ---------------------------------------------------------------- 桥接主体

class Bridge {
  constructor(cfg) {
    this.cfg = cfg;
    this.bot = null;
    this.sessions = readJson(SESSION_FILE, {});
    this.seen = new Map();
    this.chats = new Map(); // key -> { queue: [], running: false, current: null }
    this.pending = new Map(); // key -> { items: [{text, attachments}], at } 等口令缓存
    this.runningCount = 0;
    this.startedAt = Date.now();
    this.unauthNotified = new Map();
    this.healthTimer = null;
    this.tasks = new Map(); // key -> 正在执行的任务
    this.history = readJson(HISTORY_FILE, []);
    if (!Array.isArray(this.history)) this.history = [];
    this.stats = { total: 0, failed: 0 };
    this.ui = null;
    this.systemStatus = { updatedAt: 0 };
    this.systemTimer = null;
  }

  chatKey(kind, id) {
    return `${kind}:${id}`;
  }

  chatState(key) {
    let st = this.chats.get(key);
    if (!st) {
      st = { queue: [], running: false, current: null, lastActive: Date.now() };
      this.chats.set(key, st);
    }
    return st;
  }

  async start() {
    log.info('=== QQ ↔ DSH 桥接启动 ===');
    const ob = discoverOneBot(this.cfg);
    if (!ob.wsToken || !ob.httpToken) {
      throw new Error('没有从 SnowLuma 配置里读到 OneBot token；请检查 config.json 的 snowluma.homeDir / botUin');
    }
    this.cfg.snowluma = { ...this.cfg.snowluma, ...ob };
    log.info(`OneBot WS ${ob.wsUrl}`);
    log.info(`OneBot HTTP ${ob.httpUrl}`);

    this.bot = new OneBot({ ...ob, onEvent: (ev) => this.onEvent(ev), onReady: () => this.refreshLogin(true) });
    await this.ensureSnowLuma();

    try {
      const info = await this.bot.getLoginInfo();
      this.bot.selfId = info.user_id;
      this.bot.nickname = info.nickname || this.bot.nickname;
      log.info(`机器人账号在线：${info.user_id}（${info.nickname}）`);
    } catch (e) {
      log.warn(`暂时读不到登录信息：${e.message}`);
    }

    this.bot.connect();
    this.healthTimer = setInterval(() => this.healthCheck(), 30000);

    await this.refreshSystemStatus();
    this.systemTimer = setInterval(() => this.refreshSystemStatus(), 5000);

    if (this.cfg.ui?.enabled !== false) {
      this.ui = new Dashboard(this);
      await this.ui.start();
    }
  }

  stop() {
    if (this.healthTimer) clearInterval(this.healthTimer);
    if (this.systemTimer) clearInterval(this.systemTimer);
    if (this.ui) this.ui.stop();
    if (this.bot) {
      this.bot.stopped = true;
      try { this.bot.ws?.close(); } catch {}
    }
    log.info('桥接已停止');
  }

  async refreshLogin(silent = false) {
    try {
      const info = await this.bot.getLoginInfo();
      const changed = Number(info.user_id) !== Number(this.bot.selfId) || String(info.nickname || '') !== String(this.bot.nickname || '');
      this.bot.selfId = Number(info.user_id) || this.bot.selfId;
      this.bot.nickname = info.nickname || '';
      if (!silent || changed) log.info(`QQ 已上线：${info.user_id}（${info.nickname}）`);
      return info;
    } catch (e) {
      if (!silent) log.warn(`读取 QQ 登录信息失败：${e.message}`);
      // WS 还连着时不要急着判离线（可能只是 HTTP 瞬断）
      if (!this.bot.connected) {
        this.bot.selfId = 0;
        this.bot.nickname = '';
      }
      return null;
    }
  }

  /** 从 SnowLuma 当天日志判断机器人号当前是否处于登录会话中 */
  botSessionActive() {
    try {
      const d = new Date();
      const p2 = (n) => String(n).padStart(2, '0');
      const file = path.join(
        this.cfg.snowluma.homeDir,
        'logs',
        `snowluma-${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}.log`,
      );
      if (!fs.existsSync(file)) return false;
      const size = fs.statSync(file).size;
      const start = Math.max(0, size - 400 * 1024);
      const fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      fs.closeSync(fd);
      const uin = Number(this.cfg.snowluma.botUin || 0);
      let active = false;
      for (const line of buf.toString('utf8').split(/\r?\n/)) {
        if (line.includes(`session started: UIN=${uin}`)) active = true;
        else if (line.includes(`session closed: UIN=${uin}`)) active = false;
      }
      return active;
    } catch {
      return false;
    }
  }

  /** 汇总“准备工作 / 工作流”各项状态，给监视台用（缓存 5 秒） */
  async refreshSystemStatus() {
    const cfg = this.cfg;
    const exeDir = path.dirname(cfg.dsh.exe || '');
    const asar = fs.existsSync(path.join(exeDir, 'resources', 'app.asar'));
    const snowHome = cfg.snowluma.homeDir;
    const snowInstalled = !!snowHome && fs.existsSync(path.join(snowHome, 'index.mjs'));
    const snowRunning = snowInstalled ? await isPortOpen('127.0.0.1', 5099) : false;
    const botPid = readPid(path.join(STATE_DIR, 'bridge.pid'));
    const supPid = readPid(path.join(STATE_DIR, 'supervisor.pid'));
    const dshHome = process.env.DSH_HOME || path.join(process.env.USERPROFILE || '', '.dsh');
    const loggedIn = Number(this.bot?.selfId || 0) > 0 || this.botSessionActive();
    const accounts = listOneBotAccounts(cfg.snowluma.homeDir);
    const probes = snowRunning
      ? await Promise.all(
          accounts.map(async (a) => {
            const p = await probeOneBotAccount(a, 2500);
            return {
              uin: a.uin,
              nickname: p.nickname || '',
              online: !!p.online,
              current: Number(a.uin) === Number(cfg.snowluma.botUin),
              httpPort: a.http?.port || 0,
              wsPort: a.ws?.port || 0,
            };
          }),
        )
      : accounts.map((a) => ({
          uin: a.uin,
          nickname: '',
          online: false,
          current: Number(a.uin) === Number(cfg.snowluma.botUin),
          httpPort: a.http?.port || 0,
          wsPort: a.ws?.port || 0,
        }));
    this.systemStatus = {
      updatedAt: Date.now(),
      dsh: {
        installed: fs.existsSync(cfg.dsh.exe || '') && asar,
        exe: fs.existsSync(cfg.dsh.exe || ''),
        asar,
        patch: !cfg.dsh.patchFile || fs.existsSync(cfg.dsh.patchFile),
        credentials: fs.existsSync(path.join(dshHome, '.credentials.yaml')),
      },
      snowluma: { installed: snowInstalled, running: snowRunning },
      qq: {
        expected: Number(cfg.snowluma.botUin || 0),
        loggedIn,
        connectedId: Number(this.bot?.selfId || 0),
        nickname: this.bot?.nickname || '',
      },
      onebot: { connected: !!this.bot?.connected },
      bridge: { pid: botPid || process.pid, ui: Number(cfg.ui?.port || 3200) },
      supervisor: { alive: isPidAlive(supPid), pid: supPid },
      accounts: probes,
      trigger: String(cfg.behavior?.trigger || ''),
    };
  }

  async ensureSnowLuma() {
    try {
      const info = await this.bot.call('get_login_info', {}, 6000);
      this.bot.selfId = info.user_id;
      this.bot.nickname = info.nickname || this.bot.nickname;
      log.info(`SnowLuma 已在线：${info.user_id}（${info.nickname}）`);
      return true;
    } catch (e) {
      log.warn(`SnowLuma 无响应：${e.message}`);
    }
    if (!this.cfg.snowluma.autoStart) return false;

    // SnowLuma 本身还在（WebUI 5099 在监听）就不要再起一个：
    // 这时通常是账号还没登录、或 OneBot 端口被别的账号占用，交给守护脚本重启。
    if (await isPortOpen('127.0.0.1', 5099)) {
      log.warn('SnowLuma 在运行，但机器人账号的 OneBot 未就绪（等待 QQ 登录，或由守护脚本处理）');
      return false;
    }
    if (snowLumaProcessPids().length) {
      log.warn('SnowLuma 进程已存在（可能正在启动），不重复拉起');
      return false;
    }

    const home = this.cfg.snowluma.homeDir;
    if (!home || !fs.existsSync(path.join(home, 'index.mjs'))) {
      log.error(`SnowLuma 目录不存在：${home}`);
      return false;
    }
    log.info('尝试启动 SnowLuma（它会自动注入已登录的 QQ）…');
    try {
      const p = spawn(process.execPath, ['index.mjs'], {
        cwd: home,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      p.unref();
    } catch (e) {
      log.error(`启动 SnowLuma 失败：${e.message}`);
      return false;
    }
    for (let i = 0; i < 40; i++) {
      await sleep(2000);
      try {
        const info = await this.bot.call('get_login_info', {}, 5000);
        this.bot.selfId = info.user_id;
        this.bot.nickname = info.nickname || this.bot.nickname;
        log.info(`SnowLuma 就绪：${info.user_id}（${info.nickname}）`);
        return true;
      } catch {}
    }
    log.error('SnowLuma 启动超时（40 秒）');
    return false;
  }

  async healthCheck() {
    const now = Date.now();
    if (!this.bot) return;
    if (!this.bot.connected) {
      // 重连由 close 事件负责，这里只做记录
      return;
    }
    if (now - this.bot.lastEventAt > 120000) {
      log.warn('超过 120 秒没有收到心跳，主动重连 OneBot WS');
      try { this.bot.ws?.close(); } catch {}
      return;
    }
    // 用 get_login_info 刷新账号信息（这样界面上的“QQ 在线”不会停留在启动时的状态）
    const info = await this.refreshLogin(true);
    if (!info) log.warn('QQ 状态检查失败：OneBot HTTP 无响应，等待守护脚本恢复');
  }

  async onEvent(ev) {
    if (!ev || ev.post_type !== 'message') return;
    if (!this.bot.selfId && ev.self_id) this.bot.selfId = ev.self_id;

    const ageSec = Math.floor(Date.now() / 1000) - Number(ev.time || 0);
    if (Number.isFinite(ageSec) && ageSec > this.cfg.behavior.ignoreOlderThanSec) {
      log.debug(`忽略 ${ageSec}s 前的旧消息`);
      return;
    }

    const mid = String(ev.message_id ?? '');
    if (mid) {
      if (this.seen.has(mid)) return;
      this.seen.set(mid, Date.now());
      if (this.seen.size > 800) {
        const cutoff = Date.now() - 3600000;
        for (const [k, v] of this.seen) if (v < cutoff) this.seen.delete(k);
      }
    }

    const senderId = Number(ev.user_id || ev.sender?.user_id || 0);
    if (!senderId) return;

    const kind = ev.message_type === 'group' ? 'group' : 'private';
    const chatId = Number(kind === 'group' ? ev.group_id : senderId);
    if (!chatId) return;

    const segs = Array.isArray(ev.message) ? ev.message : [];
    const rawText = segs.filter((s) => s?.type === 'text').map((s) => s?.data?.text || '').join('');
    const attachments = segs
      .filter((s) => ['image', 'file', 'record', 'video'].includes(s?.type))
      .map((s) => ({ type: s.type, data: s.data || {} }));

    // 空消息（戳一戳、系统提示、临时会话等）直接忽略，避免回错人
    if (!rawText.trim() && attachments.length === 0) {
      log.debug(`忽略空消息：${kind} ${senderId}`);
      return;
    }

    if (senderId === Number(ev.self_id)) {
      log.debug(`忽略机器人自己发出的消息：${rawText.slice(0, 40)}`);
      return;
    }

    const isOwner = kind === 'private' && this.cfg.access.owners.map(Number).includes(senderId);
    const groupAllowed = kind === 'group' && this.cfg.access.groups.map(Number).includes(chatId);

    if (!isOwner && !groupAllowed) {
      log.warn(`未授权消息：${kind} ${chatId} 来自 ${senderId}：${rawText.slice(0, 60)}`);
      if (kind === 'private') {
        const last = this.unauthNotified.get(senderId) || 0;
        if (Date.now() - last > 600000) {
          this.unauthNotified.set(senderId, Date.now());
          await this.safeSend(kind, chatId, `未授权。这个号只接受主人的指令（当前你的 QQ：${senderId}）。`);
        }
      }
      return;
    }

    let text = rawText.trim();
    // 群里要求 @机器人 或前缀
    if (kind === 'group') {
      const atMe = segs.some((s) => s?.type === 'at' && Number(s?.data?.qq) === Number(ev.self_id));
      const prefix = (this.cfg.access.groupPrefix || '').trim();
      if (atMe) {
        // 去掉 @ 文本
      } else if (prefix) {
        if (!text.startsWith(prefix)) return;
        text = text.slice(prefix.length).trim();
      } else {
        return;
      }
    }

    if (!text && attachments.length) text = '看看我刚发的附件。';
    if (!text) return;

    const cmd = text.toLowerCase();
    if (['/stop', '/停止', '/cancel'].includes(cmd)) {
      await this.cmdStop(kind, chatId);
      return;
    }
    if (['/new', '/新对话', '/reset'].includes(cmd)) {
      await this.cmdNew(kind, chatId);
      return;
    }
    if (['/status', '/状态'].includes(cmd)) {
      await this.cmdStatus(kind, chatId);
      return;
    }
    if (['/help', '/帮助'].includes(cmd)) {
      await this.safeSend(
        kind,
        chatId,
        [
          '可用指令：',
          '/new  开启新对话（清空上下文）',
          '/stop  停止当前任务',
          '/status  查看状态',
          '',
          '发消息时带上「任务开始」我才会动手；没带口令的消息和文件会先攒着，',
          '等口令来了再一起处理（可以先把文字、图片、文件都发完，最后补一句任务开始）。',
          '带口令的消息会交给 DSH 执行；不带口令的会先缓存，等你再发一句口令一起处理。',
          '要发文件给你时，成品会自动发过来。',
        ].join('\n'),
      );
      return;
    }

    // —— 口令闸门：没听到口令前只缓存，不执行 ——
    const trigger = String(this.cfg.behavior.trigger || '任务开始').trim();
    const key = this.chatKey(kind, chatId);
    const PURGE = 3 * 3600 * 1000;
    const buffered = this.pending.get(key);
    const fresh = buffered && Date.now() - buffered.at < PURGE ? buffered : null;

    if (trigger && !text.includes(trigger)) {
      const bucket = fresh || { items: [], at: Date.now() };
      bucket.items.push({ text, attachments });
      bucket.at = Date.now();
      this.pending.set(key, bucket);
      log.info(
        `缓存待口令 ${key}：${text.slice(0, 60)}（附件 ${attachments.length}，已缓存 ${bucket.items.length} 条）`,
      );
      return;
    }

    const items = fresh ? [...fresh.items, { text, attachments }] : [{ text, attachments }];
    this.pending.delete(key);

    let mergedText = items
      .map((x) => x.text || '')
      .join('\n')
      .split(trigger)
      .join('')
      .trim();
    const mergedAttachments = items.flatMap((x) => x.attachments || []);

    if (!mergedText && mergedAttachments.length) mergedText = '看看我刚发的附件。';
    if (!mergedText) {
      await this.safeSend(kind, chatId, '口令收到，但没内容。');
      return;
    }

    const st = this.chatState(key);
    if (st.queue.length >= this.cfg.behavior.maxQueuePerChat) {
      await this.safeSend(kind, chatId, '排队任务太多了，等我把手头的做完再发吧。');
      return;
    }
    st.lastActive = Date.now();
    st.queue.push({
      text: mergedText,
      attachments: mergedAttachments,
      messageId: mid,
      receivedAt: Date.now(),
    });
    log.info(
      `收到任务 ${key}：${mergedText.slice(0, 80)}（合并 ${items.length} 条，附件 ${mergedAttachments.length}）`,
    );
    this.pump(key);
  }

  async safeSend(kind, chatId, text) {
    try {
      await this.bot.sendText(kind, chatId, text);
    } catch (e) {
      log.error(`发送 QQ 消息失败：${e.message}`);
    }
  }

  async pump(key) {
    const st = this.chatState(key);
    if (st.running) return;
    if (this.runningCount >= this.cfg.behavior.maxConcurrentTasks) {
      setTimeout(() => this.pump(key), 2000);
      return;
    }
    const job = st.queue.shift();
    if (!job) return;

    st.running = true;
    this.runningCount++;
    const [kind, idStr] = key.split(':');
    const chatId = Number(idStr);

    try {
      await this.executeJob(kind, chatId, job);
    } catch (e) {
      log.error(`任务异常：${e?.stack || e}`);
      await this.safeSend(kind, chatId, `任务出错了：${String(e.message || e).slice(0, 300)}`);
    } finally {
      st.running = false;
      st.current = null;
      this.runningCount--;
      setTimeout(() => this.pump(key), 300);
    }
  }

  async executeJob(kind, chatId, job) {
    const key = this.chatKey(kind, chatId);
    const cwd = path.join(this.cfg.workRoot, safeName(key));
    const inbox = path.join(cwd, 'inbox');
    const outbox = path.join(cwd, 'outbox');
    fs.mkdirSync(inbox, { recursive: true });
    fs.mkdirSync(outbox, { recursive: true });

    const startedAt = Date.now();
    const sessionId = this.sessions[key]?.sessionId || null;

    const task = {
      id: `${startedAt.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      key,
      kind,
      chatId,
      prompt: job.text,
      startedAt,
      endedAt: null,
      status: 'running',
      step: 0,
      turn: 0,
      tool: '',
      toolLabel: '',
      lastEventAt: startedAt,
      events: [],
      files: [],
      sessionId,
      child: null,
      cancelled: false,
      resultText: '',
    };
    this.tasks.set(key, task);
    this.stats.total++;

    const pushEvent = (ev) => {
      task.lastEventAt = Date.now();
      if (ev?.type === 'status') {
        if (typeof ev.step === 'number') task.step = ev.step;
        if (typeof ev.turn === 'number') task.turn = ev.turn;
      }
      const n = normalizeEvent(ev);
      if (!n) return;
      if (n.kind === 'tool') {
        task.tool = n.tool;
        task.toolLabel = friendlyTool(n.tool);
      }
      task.events.push(n);
      if (task.events.length > 300) task.events.splice(0, task.events.length - 300);
    };

    // 附件落到 inbox，供 agent 读取
    const attachmentPaths = [];
    if (job.attachments?.length) {
      for (const att of job.attachments) {
        try {
          const p = await this.downloadAttachment(kind, chatId, att, inbox);
          if (p) attachmentPaths.push(p);
        } catch (e) {
          log.warn(`附件下载失败（${att.type}）：${e.message}`);
        }
      }
    }

    if (this.cfg.behavior.ack) {
      await this.safeSend(kind, chatId, '收到，开始处理。');
    }

    const prompt = buildPrompt(job.text, attachmentPaths, cwd);
    log.info(`启动 DSH 任务 ${key} session=${sessionId || '新会话'} cwd=${cwd}`);

    let st = this.chatState(key);
    st.current = task;

    let progressSent = 0;
    let lastProgressAt = 0;
    const progressTimer = setInterval(() => {
      if (task.cancelled) return;
      const now = Date.now();
      const mins = Math.floor((now - startedAt) / 60000);
      if (mins < 1) return;
      if (progressSent >= (this.cfg.behavior.progressMax ?? 3)) return;
      if (now - lastProgressAt < Math.max(60000, this.cfg.behavior.progressEveryMs)) return;
      lastProgressAt = now;
      progressSent++;
      const doing = task.toolLabel ? `正在${task.toolLabel}` : '思考中';
      this.safeSend(kind, chatId, `还在处理（${mins} 分钟，${doing}）…`).catch(() => {});
    }, 30000);

    let result;
    try {
      result = await runDsh(this.cfg, {
        cwd,
        prompt,
        sessionId,
        onSession: (sid) => {
          task.sessionId = sid;
          this.sessions[key] = { sessionId: sid, updatedAt: Date.now() };
          writeJsonAtomic(SESSION_FILE, this.sessions);
        },
        onSpawn: (child) => {
          task.child = child;
        },
        onEvent: pushEvent,
      });

      // 会话失效时自动开新会话重试一次
      if (result.code !== 0 && sessionId && /session|会话/i.test(result.stderr) && /not found|unknown|不存在|invalid/i.test(result.stderr)) {
        log.warn('原会话无法续接，改为新会话重试');
        delete this.sessions[key];
        writeJsonAtomic(SESSION_FILE, this.sessions);
        result = await runDsh(this.cfg, {
          cwd,
          prompt,
          sessionId: null,
          onSession: (sid) => {
            task.sessionId = sid;
            this.sessions[key] = { sessionId: sid, updatedAt: Date.now() };
            writeJsonAtomic(SESSION_FILE, this.sessions);
          },
          onSpawn: (child) => { task.child = child; },
          onEvent: pushEvent,
        });
      }
    } finally {
      clearInterval(progressTimer);
      st.current = null;
    }

    if (task.cancelled) {
      task.status = 'cancelled';
      task.resultText = '已取消';
      task.endedAt = Date.now();
      this.finishTask(task);
      log.info(`任务取消 ${key} 用时 ${humanDuration(Date.now() - startedAt)}`);
      return;
    }

    if (result.timedOut) {
      task.status = 'timeout';
      await this.safeSend(kind, chatId, `任务超时（超过 ${Math.round(this.cfg.dsh.taskTimeoutMs / 60000)} 分钟），已停止。`);
    } else if (result.code !== 0 && !result.text) {
      task.status = 'error';
      this.stats.failed++;
      const reason = result.errorEvent?.message || lastMeaningfulLine(result.stderr) || `退出码 ${result.code}`;
      task.resultText = String(reason).slice(0, 400);
      await this.safeSend(kind, chatId, `任务失败：${String(reason).slice(0, 400)}`);
    } else {
      task.status = 'done';
      const text = toPlain(result.text);
      task.resultText = text || '（无文字输出）';
      if (text) {
        log.info(`回复 ${key}：${text.slice(0, 160).replace(/\n/g, ' / ')}`);
        await this.safeSend(kind, chatId, text);
      } else {
        await this.safeSend(kind, chatId, '处理完了，这次没有文字输出。');
      }
    }

    // 发送 outbox 里本次任务生成的文件
    if (!task.cancelled) {
      await this.sendOutboxFiles(kind, chatId, outbox, startedAt, cwd, task);
    }

    task.endedAt = Date.now();
    this.finishTask(task);
    log.info(`任务结束 ${key} code=${result.code} 用时 ${humanDuration(Date.now() - startedAt)}`);
  }

  finishTask(task) {
    const idx = this.history.findIndex((h) => h.id === task.id);
    if (idx >= 0) this.history.splice(idx, 1);
    this.history.unshift({
      id: task.id,
      key: task.key,
      kind: task.kind,
      chatId: task.chatId,
      prompt: task.prompt,
      startedAt: task.startedAt,
      endedAt: task.endedAt || Date.now(),
      status: task.status,
      resultText: truncate(task.resultText, 300),
      files: task.files,
      steps: task.step,
      sessionId: task.sessionId,
    });
    if (this.history.length > 50) this.history.length = 50;
    writeJsonAtomic(HISTORY_FILE, this.history);
    if (this.tasks.get(task.key)?.id === task.id) this.tasks.delete(task.key);
  }

  async sendOutboxFiles(kind, chatId, outbox, startedAt, cwd, task) {
    let files = [];
    try {
      files = listFilesRecursive(outbox)
        .map((f) => ({ f, st: fs.statSync(f) }))
        .filter((x) => x.st.mtimeMs >= startedAt - 5000)
        .sort((a, b) => a.st.mtimeMs - b.st.mtimeMs)
        .slice(0, 10)
        .map((x) => x.f);
    } catch (e) {
      log.warn(`扫描 outbox 失败：${e.message}`);
      return;
    }
    // 兜底：agent 没把成品放进 outbox 时，扫描工作目录里的常见成品文件
    if (!files.length) {
      files = this.scanFallbackDeliverables(cwd, startedAt);
      if (files.length) log.warn(`outbox 为空，兜底发送工作目录成品：${files.join(' | ')}`);
    }
    if (!files.length) return;

    for (const file of files) {
      try {
        const name = path.basename(file);
        await this.safeSend(kind, chatId, `文件：${name}`);
        await this.bot.sendFile(kind, chatId, file, name);
        log.info(`已发送文件 ${name}`);
        task?.files.push({ name, size: (() => { try { return fs.statSync(file).size; } catch { return 0; } })() });
        await sleep(600);
      } catch (e) {
        log.error(`发送文件失败 ${file}：${e.message}`);
        await this.safeSend(kind, chatId, `文件发送失败：${path.basename(file)}`);
      }
    }
    // 归档已发送文件
    try {
      const sentDir = path.join(cwd, 'sent', dayKey() + '-' + Date.now());
      fs.mkdirSync(sentDir, { recursive: true });
      for (const f of files) {
        try { fs.renameSync(f, path.join(sentDir, path.basename(f))); } catch {}
      }
    } catch {}
  }

  scanFallbackDeliverables(cwd, startedAt) {
    const exts = new Set(['.docx', '.doc', '.pdf', '.xlsx', '.xls', '.pptx', '.ppt', '.md', '.txt', '.csv', '.png', '.jpg', '.jpeg', '.zip']);
    const skip = new Set(['inbox', 'outbox', 'sent', 'node_modules', '.git', '.dsh']);
    const found = [];
    const walk = (dir, depth) => {
      if (depth > 3 || found.length >= 20) return;
      let entries = [];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (found.length >= 20) return;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (!skip.has(e.name)) walk(p, depth + 1);
        } else if (e.isFile()) {
          if (!exts.has(path.extname(e.name).toLowerCase())) continue;
          try {
            const st = fs.statSync(p);
            if (st.size > 0 && st.mtimeMs >= startedAt - 5000) found.push({ p, t: st.mtimeMs });
          } catch {}
        }
      }
    };
    walk(cwd, 0);
    return found.sort((a, b) => a.t - b.t).slice(0, 3).map((x) => x.p);
  }

  async downloadAttachment(kind, chatId, att, inbox) {
    const data = att.data || {};
    let srcPath = null;
    let url = data.url || '';
    let name = data.name || data.file_name || path.basename(String(data.file || '')) || `${att.type}-${Date.now()}`;
    name = safeName(name);
    const dest = path.join(inbox, `${Date.now()}_${name}`);
    log.debug(`附件 ${att.type} 字段：${JSON.stringify(data).slice(0, 500)}`);

    if (att.type === 'image') {
      // 先尝试 get_image 拿到本地路径
      if (data.file) {
        try {
          const info = await this.bot.call('get_image', { file: data.file }, 20000);
          if (info?.file && fs.existsSync(info.file)) srcPath = info.file;
          else if (info?.url) url = info.url;
        } catch (e) {
          log.debug(`get_image 失败：${e.message}`);
        }
      }
      if (!srcPath && !url && data.path) srcPath = data.path;
    } else if (att.type === 'file') {
      // 普通私聊文件：用 get_private_file_url 换直链（SnowLuma 的 get_file 只支持图片/语音缓存）
      if (!url && data.file_id) {
        try {
          const info = await this.bot.call(
            'get_private_file_url',
            { file_id: data.file_id, user_id: chatId, file_hash: data.file_hash || '' },
            30000,
          );
          if (info?.url) url = info.url;
        } catch (e) {
          log.warn(`get_private_file_url 失败：${e.message}`);
        }
      }
      if (!srcPath && !url && data.path) srcPath = data.path;
    } else {
      // 语音 / 视频
      const id = data.file_id || data.file || '';
      if (id) {
        try {
          const info = await this.bot.call('get_file', { file_id: id, file: data.file || '' }, 30000);
          if (info?.file && fs.existsSync(info.file)) srcPath = info.file;
          else if (info?.url) url = info.url;
        } catch (e) {
          log.debug(`get_file 失败：${e.message}`);
        }
      }
      if (!srcPath && !url && data.path) srcPath = data.path;
    }

    if (srcPath && fs.existsSync(srcPath)) {
      const ext = path.extname(srcPath);
      const out = ext && !path.extname(dest) ? dest + ext : dest;
      fs.copyFileSync(srcPath, out);
      return out;
    }
    if (url) {
      const res = await fetch(url, { signal: AbortSignal.timeout(120000) });
      if (!res.ok) throw new Error(`下载失败 HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      fs.writeFileSync(dest, buf);
      return dest;
    }
    log.warn(`附件没有可用的本地路径或 URL（${att.type}）`);
    return null;
  }

  async cmdStop(kind, chatId) {
    const key = this.chatKey(kind, chatId);
    const st = this.chatState(key);
    const task = this.tasks.get(key) || st.current;
    st.queue.length = 0;
    if (!task) {
      await this.safeSend(kind, chatId, '当前没有正在执行的任务。');
      return;
    }
    try {
      task.cancelled = true;
      if (task.child?.pid) {
        spawn('taskkill', ['/pid', String(task.child.pid), '/T', '/F'], { windowsHide: true });
      }
      await this.safeSend(kind, chatId, '已停止当前任务。');
      log.info(`用户停止任务 ${key}`);
    } catch (e) {
      await this.safeSend(kind, chatId, `停止失败：${e.message}`);
    }
  }

  async cmdNew(kind, chatId) {
    const key = this.chatKey(kind, chatId);
    delete this.sessions[key];
    writeJsonAtomic(SESSION_FILE, this.sessions);
    await this.safeSend(kind, chatId, '好，开了一个新对话。');
  }

  async cmdStatus(kind, chatId) {
    const key = this.chatKey(kind, chatId);
    const st = this.chatState(key);
    const sid = this.sessions[key]?.sessionId || '（新对话）';
    let online = '未知';
    try {
      const info = await this.bot.getLoginInfo();
      online = `${info.user_id}（${info.nickname}）在线`;
    } catch {
      online = 'SnowLuma 未响应';
    }
    const lines = [
      `QQ：${online}`,
      `本会话：${sid}`,
      `当前任务：${st.running ? '执行中' : '空闲'}`,
      `排队：${st.queue.length}`,
      `待口令缓存：${this.pending.get(key)?.items?.length || 0} 条`,
      `口令：${this.cfg.behavior.trigger || '任务开始'}`,
      `已运行：${humanDuration(Date.now() - this.startedAt)}`,
    ];
    await this.safeSend(kind, chatId, lines.join('\n'));
  }
}

function lastMeaningfulLine(text) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((s) => !s.startsWith('[') && !s.includes('模型列表'));
  return lines.length ? lines[lines.length - 1] : '';
}

function buildPrompt(userText, attachments, cwd) {
  const parts = [userText];
  if (attachments.length) {
    parts.push('\n【用户发来的附件】');
    for (const p of attachments) parts.push(`- ${p}`);
  }
  parts.push(
    [
      '',
      '---',
      '【QQ 桥接环境说明】',
      `- 你在通过 QQ 和主人聊天，最终回复会原样发到对方的手机 QQ。`,
      `- 工作目录：${cwd}`,
      '- 回复用简体中文，简短、直接、口语化；不要用 Markdown 标题、表格、代码块，QQ 不渲染。',
      `- 如果需要把文件发给对方：把成品保存到 ${path.join(cwd, 'outbox')} 目录，文件名用清楚的中文；完成后在回复里说明文件名。中间文件不要放进 outbox。`,
      '- 需要更多信息时，直接在最终回复里问，对方会接着回复你（同一会话继续）。不要调用 ask_user_question。',
      '- 下载或联网操作失败时最多重试 2 次；仍失败就先用已有内容完成能做的部分，并在回复里说明缺什么，不要无限重试。',
      '- 不要粘贴大段文件内容，只给结论和关键点。',
    ].join('\n'),
  );
  return parts.join('\n');
}

// ---------------------------------------------------------------- 监视台

class Dashboard {
  constructor(bridge) {
    this.bridge = bridge;
    this.server = null;
    this.host = '127.0.0.1';
    this.port = 3200;
  }

  async start() {
    const cfg = this.bridge.cfg.ui || {};
    this.host = cfg.host || '127.0.0.1';
    this.port = Number(cfg.port) || 3200;
    this.server = http.createServer((req, res) => {
      this.handle(req, res).catch((e) => {
        log.error(`监视台请求失败：${e?.stack || e}`);
        try { res.writeHead(500); res.end(String(e.message || e)); } catch {}
      });
    });
    await new Promise((resolve) => {
      this.server.once('error', (e) => {
        log.error(`监视台启动失败（${this.host}:${this.port}）：${e.message}`);
        resolve();
      });
      this.server.listen(this.port, this.host, () => {
        log.info(`监视台已启动：http://${this.host}:${this.port}`);
        resolve();
      });
    });
  }

  stop() {
    try { this.server?.close(); } catch {}
  }

  async handle(req, res) {
    const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    const p = url.pathname;

    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      return this.serveFile(res, DASHBOARD_FILE, 'text/html; charset=utf-8');
    }
    const staticFiles = {
      '/manifest.webmanifest': ['public/manifest.webmanifest', 'application/manifest+json; charset=utf-8'],
      '/sw.js': ['public/sw.js', 'application/javascript; charset=utf-8'],
      '/icon-192.png': ['public/icon-192.png', 'image/png'],
      '/icon-512.png': ['public/icon-512.png', 'image/png'],
    };
    if (req.method === 'GET' && staticFiles[p]) {
      const [rel, type] = staticFiles[p];
      return this.serveFile(res, path.join(__dirname, rel), type);
    }
    if (req.method === 'GET' && p === '/api/state') {
      return this.json(res, this.state());
    }
    if (req.method === 'GET' && p === '/api/log') {
      return this.json(res, { text: this.tailLog(Number(url.searchParams.get('lines')) || 200) });
    }
    if (req.method === 'GET' && p === '/api/supervisor-log') {
      return this.json(res, { text: this.tailSupervisorLog(Number(url.searchParams.get('lines')) || 200) });
    }
    if (req.method === 'POST' && p === '/api/repair') {
      const actions = await this.repair();
      return this.json(res, { ok: true, actions, setup: this.bridge.systemStatus });
    }
    if (req.method === 'POST' && p === '/api/open-logs') {
      try { spawn('explorer.exe', [LOG_DIR], { detached: true, stdio: 'ignore' }); } catch {}
      return this.json(res, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/cancel') {
      const body = await this.body(req);
      const key = String(body.key || '');
      const [kind, id] = key.split(':');
      if (kind && id) await this.bridge.cmdStop(kind, Number(id));
      return this.json(res, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/open') {
      const body = await this.body(req);
      this.openFolder(String(body.key || ''));
      return this.json(res, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/simulate') {
      // 本地调试：伪造一条来自主人的 QQ 消息，跑通整条链路（会真的发 QQ）
      const body = await this.body(req);
      const owner = Number((this.bridge.cfg.access.owners || [])[0] || 0);
      if (!owner) return this.json(res, { ok: false, error: 'no owner' });
      const ev = {
        post_type: 'message',
        message_type: 'private',
        self_id: this.bridge.bot?.selfId || 0,
        user_id: owner,
        time: Math.floor(Date.now() / 1000),
        message_id: 'sim-' + Date.now(),
        message: [{ type: 'text', data: { text: String(body.prompt || '监视台自检') } }],
      };
      this.bridge.onEvent(ev).catch(() => {});
      return this.json(res, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/switch-account') {
      const body = await this.body(req);
      const uin = Number(body.uin);
      const accounts = listOneBotAccounts(this.bridge.cfg.snowluma.homeDir);
      if (!uin || !accounts.some((a) => Number(a.uin) === uin)) {
        return this.json(res, { ok: false, error: '未找到该账号的 OneBot 配置' });
      }
      try {
        const raw = readJsonFile(CONFIG_PATH);
        raw.snowluma.botUin = uin;
        allowOtherAccounts(raw, accounts, uin);
        writeJsonAtomic(CONFIG_PATH, raw);
      } catch (e) {
        return this.json(res, { ok: false, error: `写入配置失败：${e.message}` });
      }
      try {
        const p2 = spawn(process.execPath, [path.join(ROOT, 'src', 'restart-stack.mjs')], {
          cwd: ROOT,
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        });
        p2.unref();
      } catch (e) {
        return this.json(res, { ok: false, error: `启动重启脚本失败：${e.message}` });
      }
      log.info(`控制台请求切换机器人账号 → ${uin}`);
      return this.json(res, { ok: true, uin, restarting: true });
    }
    if (req.method === 'GET' && p === '/api/file') {
      return this.serveWorkFile(res, url.searchParams);
    }
    if (p === '/favicon.ico') {
      res.writeHead(204);
      return res.end();
    }
    res.writeHead(404);
    res.end('not found');
  }

  state() {
    const b = this.bridge;
    const now = Date.now();
    const current = [...b.tasks.values()].map((t) => ({
      id: t.id,
      key: t.key,
      kind: t.kind,
      chatId: t.chatId,
      prompt: truncate(t.prompt, 800),
      startedAt: t.startedAt,
      elapsedMs: now - t.startedAt,
      step: t.step,
      turn: t.turn,
      tool: t.tool,
      toolLabel: t.toolLabel,
      idleMs: now - t.lastEventAt,
      lastEventAt: t.lastEventAt,
      sessionId: t.sessionId,
      events: t.events.slice(-60),
    }));

    const queue = [];
    for (const [key, st] of b.chats) {
      for (const q of st.queue) {
        queue.push({ key, prompt: truncate(q.text, 160), waitingMs: now - (q.receivedAt || now) });
      }
    }

    const history = b.history.slice(0, 20).map((h) => ({
      id: h.id,
      key: h.key,
      prompt: truncate(h.prompt, 200),
      startedAt: h.startedAt,
      endedAt: h.endedAt,
      durationMs: (h.endedAt || now) - h.startedAt,
      status: h.status,
      resultText: truncate(h.resultText, 240),
      files: h.files || [],
      steps: h.steps || 0,
    }));

    const pending = [];
    for (const [key, bucket] of b.pending || new Map()) {
      if (bucket?.items?.length) pending.push({ key, count: bucket.items.length });
    }

    return {
      now,
      bridge: {
        startedAt: b.startedAt,
        uptimeMs: now - b.startedAt,
        ws: !!b.bot?.connected,
        selfId: b.bot?.selfId || 0,
        nickname: b.bot?.nickname || '',
      },
      stats: {
        running: current.length,
        queued: queue.length,
        total: b.stats.total,
        failed: b.stats.failed,
        done: b.history.filter((h) => h.status === 'done').length,
      },
      current,
      queue,
      history,
      pending,
      setup: b.systemStatus || {},
      ui: { host: this.host, port: this.port },
    };
  }

  async repair() {
    const b = this.bridge;
    const actions = [];

    // 1. 守护进程
    const supPid = readPid(path.join(STATE_DIR, 'supervisor.pid'));
    if (!isPidAlive(supPid)) {
      try {
        const p = spawn(process.execPath, [path.join(ROOT, 'src', 'supervisor.mjs')], {
          cwd: ROOT,
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        });
        p.unref();
        actions.push('已启动守护进程');
      } catch (e) {
        actions.push(`启动守护失败：${e.message}`);
      }
    }

    // 2. SnowLuma / OneBot：统一交给守护重启（写一个请求文件），避免两边同时拉起造成重复进程
    const snowRunning = await isPortOpen('127.0.0.1', 5099);
    let needRestart = !snowRunning;
    if (snowRunning) {
      try {
        await b.bot.getLoginInfo();
      } catch {
        if (b.botSessionActive() || Number(b.bot?.selfId || 0) > 0) needRestart = true;
        else actions.push(`等待 QQ ${b.cfg.snowluma.botUin} 登录`);
      }
    }
    if (needRestart) {
      try {
        fs.writeFileSync(path.join(STATE_DIR, 'restart-snowluma'), String(Date.now()), 'utf8');
        actions.push('已通知守护重启 SnowLuma');
      } catch (e) {
        actions.push(`写入重启请求失败：${e.message}`);
      }
      let back = false;
      for (let i = 0; i < 30; i++) {
        await sleep(1000);
        try {
          const info = await b.bot.getLoginInfo();
          if (info?.user_id) { back = true; break; }
        } catch {}
      }
      actions.push(back ? 'SnowLuma 已恢复，OneBot 已连接' : 'SnowLuma 还在启动，请稍候刷新');
    }

    await b.refreshSystemStatus();
    if (!actions.length) actions.push('链路正常，无需修复');
    return actions;
  }

  tailSupervisorLog(lines = 200) {
    try {
      const files = fs.readdirSync(LOG_DIR).filter((f) => f.startsWith('supervisor-') && f.endsWith('.log')).sort();
      if (!files.length) return '（暂无守护日志）';
      const text = fs.readFileSync(path.join(LOG_DIR, files[files.length - 1]), 'utf8');
      return text.split(/\r?\n/).filter(Boolean).slice(-Math.min(lines, 1000)).join('\n');
    } catch (e) {
      return `读取守护日志失败：${e.message}`;
    }
  }

  tailLog(lines = 200) {
    const file = path.join(LOG_DIR, `bridge-${dayKey()}.log`);
    const target = fs.existsSync(file) ? file : this.latestLog();
    if (!target) return '（暂无日志）';
    try {
      const text = fs.readFileSync(target, 'utf8');
      const arr = text.split(/\r?\n/).filter(Boolean);
      return arr.slice(-Math.min(lines, 1000)).join('\n');
    } catch (e) {
      return `日志读取失败：${e.message}`;
    }
  }

  latestLog() {
    try {
      const files = fs.readdirSync(LOG_DIR).filter((f) => f.startsWith('bridge-') && f.endsWith('.log')).sort();
      return files.length ? path.join(LOG_DIR, files[files.length - 1]) : null;
    } catch {
      return null;
    }
  }

  serveWorkFile(res, params) {
    const key = String(params.get('key') || '');
    const name = String(params.get('name') || '');
    const root = this.bridge.cfg.workRoot;
    const dir = path.join(root, safeName(key));
    if (!key || !name || !path.resolve(dir).startsWith(path.resolve(root))) {
      res.writeHead(400);
      return res.end('bad request');
    }
    const found = listFilesRecursive(dir).find((f) => path.basename(f) === name);
    if (!found) {
      res.writeHead(404);
      return res.end('file not found');
    }
    const stat = fs.statSync(found);
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': stat.size,
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
    });
    fs.createReadStream(found).pipe(res);
  }

  serveFile(res, file, type) {
    try {
      const data = fs.readFileSync(file);
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      res.end(data);
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`读取 ${file} 失败：${e.message}`);
    }
  }

  json(res, obj) {
    const data = JSON.stringify(obj);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(data);
  }

  body(req) {
    return new Promise((resolve) => {
      let s = '';
      req.on('data', (c) => { s += c; if (s.length > 1e6) req.destroy(); });
      req.on('end', () => {
        try { resolve(JSON.parse(s || '{}')); } catch { resolve({}); }
      });
    });
  }

  openFolder(key) {
    const dir = path.join(this.bridge.cfg.workRoot, safeName(key));
    try {
      fs.mkdirSync(dir, { recursive: true });
      spawn('explorer.exe', [dir], { detached: true, stdio: 'ignore' });
    } catch (e) {
      log.warn(`打开目录失败：${e.message}`);
    }
  }
}



async function main() {
  const arg = (process.argv[2] || '').toLowerCase();
  const cfg = loadConfig();

  if (arg === 'check') {
    const ob = discoverOneBot(cfg);
    log.info(`配置：${CONFIG_PATH}`);
    log.info(`OneBot WS：${ob.wsUrl}（token ${ob.wsToken ? '已读取' : '缺失'}）`);
    log.info(`OneBot HTTP：${ob.httpUrl}（token ${ob.httpToken ? '已读取' : '缺失'}）`);
    try {
      const res = await fetch(new URL('get_login_info', ob.httpUrl), {
        method: 'POST',
        headers: { Authorization: `Bearer ${ob.httpToken}`, 'Content-Type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(8000),
      });
      const j = await res.json();
      log.info(`SnowLuma：${JSON.stringify(j.data)}`);
    } catch (e) {
      log.error(`SnowLuma 不可用：${e.message}`);
    }
    log.info(`DSH：${cfg.dsh.exe}`);
    log.info(`DSH CLI：${cfg.dsh.cli}`);
    log.info(`patch：${cfg.dsh.patchFile}（${fs.existsSync(cfg.dsh.patchFile) ? '存在' : '缺失'}）`);
    return;
  }

  if (arg === 'selftest') {
    const ob = discoverOneBot(cfg);
    const bot = new OneBot({ ...ob, onEvent: async () => {} });
    const info = await bot.getLoginInfo();
    bot.selfId = info.user_id;
    log.info(`机器人 ${info.user_id} 在线，开始 DSH 自检…`);
    const cwd = path.join(cfg.workRoot, '_selftest');
    fs.mkdirSync(cwd, { recursive: true });
    log.info(`DSH exe=${cfg.dsh.exe}`);
    log.info(`DSH cli=${cfg.dsh.cli}`);
    log.info(`DSH patch=${cfg.dsh.patchFile} perm=${cfg.dsh.permissionMode} cwd=${cwd}`);
    const res = await runDsh(cfg, {
      cwd,
      prompt: '只回复四个字母：PONG',
      sessionId: null,
      onSession: () => {},
    });
    log.info(`DSH 返回：code=${res.code} text=${JSON.stringify(res.text)}`);
    if (res.code !== 0) {
      const tail = String(res.stderr || '').split(/\r?\n/).filter(Boolean).slice(-6).join('\n');
      log.warn(`DSH stderr 末尾：\n${tail}`);
    }
    await bot.sendText('private', info.user_id, `桥接自检：${res.text || '（无输出）'}`);
    log.info('自检消息已发送到机器人自己的 QQ');
    return;
  }

  if (arg === 'simulate') {
    // 调试用：把一段文字当成任务执行，结果发到机器人自己的 QQ（不经过入站事件）
    const text = process.argv.slice(3).join(' ').trim() || '你好，做个简单自检';
    cfg.behavior.ack = false;
    const bridge = new Bridge(cfg);
    await bridge.start();
    try {
      const info = await bridge.bot.getLoginInfo();
      bridge.bot.selfId = info.user_id;
      log.info(`模拟任务：${text}`);
      await bridge.executeJob('private', info.user_id, {
        text,
        attachments: [],
        messageId: 'sim-' + Date.now(),
        receivedAt: Date.now(),
      });
      log.info('模拟任务结束，结果已发到机器人自己的 QQ');
    } finally {
      bridge.stop();
    }
    return;
  }

  // 单实例锁：避免手动启动多份桥接
  const lockFile = path.join(STATE_DIR, 'bridge.pid');
  try {
    if (fs.existsSync(lockFile)) {
      const oldPid = Number(fs.readFileSync(lockFile, 'utf8').trim());
      if (oldPid && oldPid !== process.pid) {
        try {
          process.kill(oldPid, 0);
          log.error(`已有桥接实例在运行（PID ${oldPid}），本次退出`);
          return;
        } catch {}
      }
    }
    fs.writeFileSync(lockFile, String(process.pid));
    process.on('exit', () => {
      try {
        if (Number(fs.readFileSync(lockFile, 'utf8').trim()) === process.pid) fs.unlinkSync(lockFile);
      } catch {}
    });
  } catch (e) {
    log.warn(`单实例锁不可用：${e.message}`);
  }

  const bridge = new Bridge(cfg);
  await bridge.start();

  // 启动后先给主人发一条上线提示（可通过 behavior.ack 关闭）
  if (cfg.behavior.ack) {
    for (const owner of cfg.access.owners.slice(0, 1)) {
      try {
        await sleep(1200);
        await bridge.bot.sendText('private', owner, `DSH 桥接已上线，发消息就能派任务。\n监视台：http://${cfg.ui.host}:${cfg.ui.port}`);
      } catch (e) {
        log.debug(`上线提示未发送：${e.message}`);
      }
    }
  }

  const shutdown = () => {
    bridge.stop();
    setTimeout(() => process.exit(0), 300);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('unhandledRejection', (e) => log.error(`未处理的 Promise 拒绝：${e?.stack || e}`));
}

main().catch((e) => {
  log.error(`启动失败：${e?.stack || e}`);
  process.exit(1);
});
