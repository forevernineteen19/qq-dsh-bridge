// SnowLuma 账号配置的公共工具：列账号、探测在线、整理 OneBot 端口
import fs from 'node:fs';
import path from 'node:path';

export function readJsonFile(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

/** 读取 SnowLuma 的 onebot_<uin>.json，列出本机配置过的 QQ 账号 */
export function listOneBotAccounts(snowHome) {
  if (!snowHome) return [];
  const dir = path.join(snowHome, 'config');
  if (!fs.existsSync(dir)) return [];
  const files = fs.readdirSync(dir).filter((f) => /^onebot_\d+\.json$/.test(f)).sort();
  const out = [];
  for (const f of files) {
    const file = path.join(dir, f);
    let data = null;
    try {
      data = readJsonFile(file);
    } catch {
      continue;
    }
    const uin = Number((f.match(/onebot_(\d+)\.json/) || [])[1] || 0);
    const http = data?.networks?.httpServers?.[0];
    const ws = data?.networks?.wsServers?.[0];
    out.push({
      uin,
      file,
      data,
      http: http
        ? { host: http.host || '127.0.0.1', port: Number(http.port) || 0, path: http.path || '/', token: http.accessToken || '' }
        : null,
      ws: ws
        ? { host: ws.host || '127.0.0.1', port: Number(ws.port) || 0, path: ws.path || '/', token: ws.accessToken || '' }
        : null,
    });
  }
  return out;
}

/**
 * 让所有账号的 OneBot 端口互不冲突（机器人号优先保留原端口）。
 * 默认端口被占时，依次往后找空闲端口；改动前会备份原配置。
 */
export function normalizeOneBotPorts(snowHome, preferredUin) {
  const accounts = listOneBotAccounts(snowHome);
  accounts.sort((a, b) => {
    if (a.uin === Number(preferredUin)) return -1;
    if (b.uin === Number(preferredUin)) return 1;
    return a.uin - b.uin;
  });

  const used = new Set([5099, 3200]);
  const changes = [];
  const adapters = [];
  for (const acct of accounts) {
    for (const key of ['httpServers', 'wsServers']) {
      for (const s of acct.data?.networks?.[key] || []) adapters.push({ acct, key, s });
    }
  }

  const reserve = (port) => {
    const n = Number(port) || 0;
    if (!n || used.has(n) || n === 5099 || n === 3200) return false;
    used.add(n);
    return true;
  };

  let changed = false;
  for (const { acct, key, s } of adapters) {
    if (!reserve(s.port)) {
      let p = 3000;
      while (used.has(p) || p === 5099 || p === 3200) p++;
      s.port = p;
      used.add(p);
      changed = true;
      changes.push(`${acct.uin} ${key === 'httpServers' ? 'HTTP' : 'WS'} → ${p}`);
    }
  }

  if (changed) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    for (const acct of accounts) {
      try {
        fs.copyFileSync(acct.file, `${acct.file}.bak-${stamp}`);
        fs.writeFileSync(acct.file, JSON.stringify(acct.data, null, 2), 'utf8');
      } catch (e) {
        changes.push(`写入 ${acct.file} 失败：${e.message}`);
      }
    }
  }

  return { changed, changes, accounts: listOneBotAccounts(snowHome) };
}

/** 探测某个账号的 OneBot HTTP 是否在线（= 该 QQ 已登录且适配器已启动） */
export async function probeOneBotAccount(acct, timeoutMs = 3000) {
  if (!acct?.http?.port) return { online: false };
  try {
    const base = `http://${acct.http.host}:${acct.http.port}${acct.http.path || '/'}`;
    const res = await fetch(new URL('get_login_info', base), {
      method: 'POST',
      headers: { Authorization: `Bearer ${acct.http.token}`, 'Content-Type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const j = await res.json();
    if (j?.status === 'failed' || (j?.retcode !== undefined && j.retcode !== 0)) return { online: false };
    const d = j.data || {};
    if (!d.user_id) return { online: false };
    return { online: true, userId: Number(d.user_id), nickname: d.nickname || '' };
  } catch {
    return { online: false };
  }
}

/** 切换机器人账号时，把其他已配置的 QQ 号加进白名单，方便用另一个号发命令 */
export function allowOtherAccounts(rawConfig, accounts, selectedUin) {
  const owners = new Set((rawConfig.access?.owners || []).map(Number));
  for (const a of accounts) {
    if (Number(a.uin) !== Number(selectedUin)) owners.add(Number(a.uin));
  }
  rawConfig.access = { ...(rawConfig.access || {}), owners: [...owners] };
  return [...owners];
}
