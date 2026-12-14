// 判断 SnowLuma 进程是否已在运行（不仅看端口，避免启动瞬间重复拉起）
import { execFileSync } from 'node:child_process';

export function snowLumaProcessPids() {
  try {
    const command =
      "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'index\\.mjs' } | ForEach-Object { $_.ProcessId }";
    const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', command], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
    });
    return String(out)
      .split(/\s+/)
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n > 0);
  } catch {
    return [];
  }
}
