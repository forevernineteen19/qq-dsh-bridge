// 监视台设计预览：不连 QQ，只喂演示数据，用来调界面 / 生成 README 截图
// 用法：node src/preview.mjs [port]   然后打开 http://127.0.0.1:3201/
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HTML = path.join(__dirname, 'dashboard.html');
const PORT = Number(process.argv[2]) || 3201;

const t0 = Date.now();
const ev = (s, kind, text, tool) => ({ at: t0 - s * 1000, kind, text, tool });

// 全部为虚构演示数据
const BOT_UIN = 10000001;
const OWNER_UIN = 10000002;

const mock = {
  bridge: {
    startedAt: t0 - 3600_000,
    uptimeMs: 3600_000,
    ws: true,
    selfId: BOT_UIN,
    nickname: '演示账号',
  },
  stats: { running: 1, queued: 1, total: 12, failed: 1, done: 10 },
  current: [
    {
      key: `private:${OWNER_UIN}`,
      kind: 'private',
      chatId: OWNER_UIN,
      prompt: '整理一份本周项目周报，保存为 Word 并发送给我。',
      startedAt: t0 - 372_000,
      elapsedMs: 372_000,
      step: 18,
      turn: 2,
      tool: 'pwsh',
      toolLabel: '执行命令',
      idleMs: 2000,
      lastEventAt: t0 - 2000,
      sessionId: 'session-demo-0001',
      events: [
        ev(360, 'tool', '查看工作目录中的笔记', 'pwsh'),
        ev(340, 'result', '找到 notes.md、数据.csv'),
        ev(300, 'tool', '读取 notes.md', 'read'),
        ev(280, 'say', '已读取本周的笔记，正在汇总要点。'),
        ev(220, 'tool', '运行脚本生成 Word 周报', 'pwsh'),
        ev(210, 'result', '已生成 周报_2026-12-14.docx'),
        ev(180, 'tool', '检查文档内容与格式', 'read'),
        ev(160, 'result', '标题、段落、列表均正常'),
        ev(120, 'tool', '把成品复制到 outbox 目录', 'pwsh'),
        ev(100, 'result', 'outbox/项目周报.docx（12.4 KB）'),
        ev(60, 'tool', '校验文件可打开', 'pwsh'),
        ev(30, 'result', '校验通过'),
        ev(4, 'say', '正在整理最后的结论。'),
        ev(2, 'tool', '等待发送结果', 'pwsh'),
      ],
      files: [],
    },
  ],
  queue: [{ key: `private:${OWNER_UIN}`, prompt: '顺便把上周的数据也补进附录。', waitingMs: 42_000 }],
  history: [
    { id: 'h1', key: `private:${OWNER_UIN}`, prompt: '帮我写一份 300 字的周报，存成 Word 发我', startedAt: t0 - 1800_000, endedAt: t0 - 1797_000, durationMs: 3000, status: 'done', resultText: '周报已生成并发送。', files: [{ name: '项目周报.docx', size: 12400 }], steps: 6 },
    { id: 'h2', key: `private:${OWNER_UIN}`, prompt: '把示例文档里的标题改成「季度总结」', startedAt: t0 - 2400_000, endedAt: t0 - 2388_000, durationMs: 12_000, status: 'done', resultText: '改好了。', files: [{ name: '示例文档_修改版.docx', size: 31420 }], steps: 9 },
    { id: 'h3', key: `private:${OWNER_UIN}`, prompt: '查一下本机 Node 版本', startedAt: t0 - 3000_000, endedAt: t0 - 2985_000, durationMs: 15_000, status: 'error', resultText: '命令执行超时', files: [], steps: 4 },
  ],
  pending: [],
  setup: {
    updatedAt: t0,
    dsh: { installed: true, exe: true, asar: true, patch: true, credentials: true },
    snowluma: { installed: true, running: true },
    qq: { expected: BOT_UIN, loggedIn: true, connectedId: BOT_UIN, nickname: '演示账号' },
    onebot: { connected: true },
    bridge: { pid: 12345, ui: PORT },
    supervisor: { alive: true, pid: 1234 },
    accounts: [
      { uin: BOT_UIN, nickname: '演示账号', online: true, current: true, httpPort: 3000, wsPort: 3001 },
      { uin: OWNER_UIN, nickname: '演示二号', online: false, current: false, httpPort: 3002, wsPort: 3003 },
    ],
    trigger: '任务开始',
  },
  ui: { host: '127.0.0.1', port: PORT },
};

const logText = [
  '[2026-12-14 18:05:39] INFO  收到任务 private:10000002：整理一份本周项目周报…',
  '[2026-12-14 18:05:40] INFO  启动 DSH 任务 private:10000002 session=session-demo-0001',
  '[2026-12-14 18:06:02] INFO  回复 private:10000002：已开始整理周报。',
  '[2026-12-14 18:08:04] INFO  已发送文件 项目周报.docx',
  '[2026-12-14 18:09:12] INFO  监视台已启动：http://127.0.0.1:3200',
].join('\n');

http
  .createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(fs.readFileSync(HTML));
      return;
    }
    if (url.pathname === '/api/state') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ...mock, now: Date.now() }));
      return;
    }
    if (url.pathname === '/api/log') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ text: logText }));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  })
  .listen(PORT, '127.0.0.1', () => console.log(`preview http://127.0.0.1:${PORT}`));
