# QQ ↔ DeepSeek Harness 远程任务桥

> A Windows bridge that turns QQ messages into DeepSeek Harness (DSH) tasks, with a real-time dashboard, one-click connect/disconnect, and per-account switching.

把 QQ 变成你的 DeepSeek Harness 远程入口：在 QQ 里发任务，电脑上的 DSH 执行，文字结果和文件自动发回 QQ。带实时监视台、账号切换、一键连接/断开。

> 本仓库只包含桥接和监控代码。**不包含** QQ、SnowLuma、DeepSeek Harness，也**不包含**任何 QQ 号、令牌、API Key、Cookie 或账号凭据。运行时的 `config.json`、`logs/`、`state/`、`work/` 都在本机，并由 `.gitignore` 排除。

![监视台（演示数据）](docs/console.png)

*示意图，使用虚构的演示数据。*

## 功能

- **一键连接 / 一键断开**：不用开机自启，登录 QQ 后双击 `一键连接.cmd` 即可；用完后一键停止全部进程，释放资源。
- **账号自由切换**：连接时列出本机已配置的 QQ 账号及在线状态；连接后也能在监视台顶部下拉切换，或登录另一个号后再切换。
- **实时监视台**：任务原文、运行时间、步骤、工具调用/结果时间线、排队、最近完成、文件下载、日志、停止任务。
- **任务结果回传**：agent 写完的 Word / Excel / PDF / 图片等放到 `outbox/`，任务结束自动通过 QQ 发回。
- **指令口令**：默认必须带 `任务开始` 才会执行；不带口令的消息先缓存，避免随手聊天被当成任务。
- **开机不自启**：只有你双击连接时才启动 SnowLuma、守护和桥接。
- **PWA**：监视台可安装成桌面应用（Chrome/Edge）。

### English quick start

1. Install Node.js 22+, DeepSeek Harness (logged in), and SnowLuma (logged into a QQ account once).
2. Clone this repo and run `node src/connect.mjs` (or double-click `一键连接.cmd`). The first run creates `config.json` via a setup wizard.
3. Pick a QQ account, open <http://127.0.0.1:3200>, and send `任务开始 <your task>` from a whitelisted QQ account.
4. Run `node src/disconnect.mjs` (or `一键断开.cmd`) to stop everything. There is no auto-start at boot.

## 环境要求

- Windows 10 / 11
- Node.js **≥ 22**
- **DeepSeek Harness 桌面版**（已登录 DeepSeek 账号），并支持 `headless` profile 与 CLI
- **SnowLuma**：需要你自行准备的第三方 QQ OneBot v11 网关（本项目不包含、不修改、不分发它）
  - 上游仓库：<https://github.com/Stlara-F/SnowLuma>
  - 开发时使用的版本：SnowLuma 1.14.20（Windows x64）
- 一个**已登录的 QQ 号**（建议另外准备一个号用来给机器人发命令；也可以用白名单里的其他号）

> ⚠️ SnowLuma 会注入本机 QQ 客户端，属于第三方非官方方式，可能存在账号风险；请自行评估并遵守相关协议。
> 本项目在 Windows 11 + DeepSeek Harness 0.2.1-rc.3 + SnowLuma 1.14.20 上验证；其他版本可能需要调整。

## 快速开始

### 1. 安装并准备

1. 安装 **Node.js ≥ 22**（`node -v` 确认）。
2. 安装 **DeepSeek Harness** 桌面版，打开并登录。
3. 准备并启动 **SnowLuma**，登录你想接入的 QQ 号；确认 SnowLuma 的 `config/` 下生成了 `onebot_<QQ号>.json`（首次登录后通常会自动生成）。
4. 下载本项目：

```powershell
git clone https://github.com/forevernineteen19/qq-dsh-bridge.git
cd qq-dsh-bridge
```

### 2. 首次运行（自动配置向导）

双击 **`setup.cmd`** 或 **`一键连接.cmd`**。如果还没有 `config.json`，会先进入配置向导：

- 自动检测本机正在运行的 `DeepSeek Harness.exe`；如果没检测到，会让你手动填路径
- 自动检测 SnowLuma 目录；检测不到会提示你填（包含 `index.mjs` 的目录）
- 询问允许发命令的 QQ 号（可留空，之后可编辑 `config.json`）
- 写出 `config.json`（**不会进 Git**）

也可以手动配置：

```powershell
Copy-Item config.example.json config.json
notepad config.json
```

> 如果先运行的是 `setup.cmd`：首次写完 `config.json` 后，它会提示你双击 `一键连接.cmd` 选择 QQ 账号（`setup.cmd` 只做环境自检，不替你做账号选择）。

需要填写的关键字段：

| 字段 | 说明 |
|---|---|
| `snowluma.homeDir` | SnowLuma 安装目录（含 `index.mjs`） |
| `dsh.exe` | `DeepSeek Harness.exe` 完整路径 |
| `dsh.cli` | DSH CLI 的 `bin.js` 路径（一般在 `resources\app.asar\dsh\node_modules\@deepseek-ai\dsh\lib\bin.js`） |
| `access.owners` | 允许发命令的 QQ 号（数组） |
| `workRoot` | 任务工作目录（默认 `work`，相对项目目录） |

> `config/cred-enable.yml` 会让 DSH 的 `headless` 模式复用桌面版已保存的登录凭据。若你的 DSH 版本里 profile 结构有变化，请按实际版本调整。

### 3. 连接

- 双击 **`一键连接.cmd`**，或运行：

```powershell
node src\connect.mjs
```

- 脚本会启动 SnowLuma、扫描本机 QQ 账号、列出在线/未登录状态，让你选一个。
- 选定后自动写入 `config.json`、重启守护/桥接、打开监视台。
- 监视台：**<http://127.0.0.1:3200>**

### 4. 发任务

在 QQ 里给选中的机器人号发消息，**必须带口令**（默认 `任务开始`）：

```text
任务开始 把桌面上的 简历.docx 里“期望薪资”改成 15k，改完发我
任务开始 帮我写一份 300 字周报，存成 Word 发我
任务开始 查一下今天天气
```

也可以先把文字、图片、文件都发完，最后单独发一句 `任务开始`，桥接会把前面（3 小时内）缓存的内容合并成一个任务。

| 指令 | 作用 |
|---|---|
| `/new` | 开新对话（清空该聊天的 DSH 上下文） |
| `/stop` | 停止当前任务 |
| `/status` | 查看 QQ 在线、当前会话、排队、缓存条数 |
| `/help` | 指令说明 |

### 5. 用完断开

双击 **`一键断开.cmd`**，或运行：

```powershell
node src\disconnect.mjs
```

会停止 SnowLuma、守护和桥接，保留配置、会话和工作目录。下次重新 `一键连接` 即可。

## 账号切换

- **连接时**：`connect.mjs` 会探测 SnowLuma 配置中的每个账号（`onebot_<uin>.json`），通过各账号的 OneBot HTTP 接口检测是否在线，让你选择。
- **连接后**：监视台顶部「机器人账号」下拉框 → 选另一个号 →「切换连接」。桥接会重启并使用新账号的 OneBot 端口/token。
- 切到未登录的账号时，监视台会提示你登录它；登录后等待 10~30 秒会自动接通。
- 每个账号的 OneBot 端口会自动整理成互不冲突的值（`connect.mjs` / `setup.cmd` 会处理）。
- 切换账号时会把其他已配置的 QQ 号自动加入白名单，方便用另一个号发命令。
- 要增加新账号：先在电脑上登录该号一次，让 SnowLuma 生成它的 `onebot_<uin>.json`；之后它会出现在连接列表里。

## 监视台

- **6 步工作流**：DSH 环境 / QQ 登录 / SnowLuma 注入 / OneBot / 桥接 / 守护进程
- **机器人账号**下拉 + 切换连接
- **一键修复**：拉起守护/SnowLuma，必要时重新注入
- **实时任务**：原文、时长、步数、当前工具、时间线
- **停止任务**、排队、最近完成（可下载成品）、桥接日志
- **PWA**：Chrome/Edge 可安装为桌面应用；桌面快捷方式可自行创建

更多截图与操作说明见 [docs/完整工作流.md](docs/完整工作流.md)。

## 目录结构

```text
qq-dsh-bridge/
├─ 一键连接.cmd          选择账号并启动
├─ 一键断开.cmd          停止 SnowLuma / 守护 / 桥接
├─ setup.cmd             环境自检（首次也会触发配置向导）
├─ start.cmd             一键连接别名
├─ config.example.json   配置模板（复制为 config.json）
├─ config/cred-enable.yml DSH headless 复用桌面凭据
├─ src/
│  ├─ connect.mjs        连接与账号选择
│  ├─ disconnect.mjs     断开
│  ├─ init-config.mjs    首次配置向导
│  ├─ supervisor.mjs     守护
│  ├─ bridge.mjs         桥接 + 监视台 API
│  ├─ dashboard.html     监视台页面
│  ├─ preflight.mjs      setup.cmd 自检逻辑
│  ├─ accounts.mjs       账号/端口/在线探测
│  ├─ preview.mjs        演示数据预览（用于调 UI）
│  └─ public/            PWA 图标、manifest、Service Worker
├─ docs/
│  ├─ 完整工作流.md
│  └─ console.png       演示数据截图
└─ work/                运行后生成，已被 .gitignore 忽略
```

## 配置说明

完整配置见 `config.example.json`，常用字段：

| 字段 | 说明 |
|---|---|
| `snowluma.homeDir` | SnowLuma 安装目录 |
| `snowluma.botUin` | 当前连接的 QQ 号（由连接/切换自动写入） |
| `snowluma.autoStart` | 是否让桥接自己拉起 SnowLuma；默认 `false`，由守护/连接脚本负责 |
| `dsh.exe` / `dsh.cli` | DSH 桌面程序与 headless CLI 路径 |
| `dsh.profile` | 默认 `headless` |
| `dsh.patchFile` | 凭据补丁文件，相对项目目录 |
| `dsh.permissionMode` | 默认 `danger-full-access`，agent 可读写本机文件 |
| `dsh.taskTimeoutMs` | 单任务超时 |
| `access.owners` | 允许发命令的 QQ 号列表（也可加群/设备号） |
| `access.groups` | 允许的群号（默认不响应群聊） |
| `behavior.trigger` | 任务口令，默认 `任务开始` |
| `behavior.progressEveryMs` / `progressMax` | “还在处理”提示间隔与最多次数 |
| `ui.port` | 监视台端口，默认 3200 |
| `workRoot` | 任务工作目录，默认 `work` |

**安全提醒**：`config.json` 会包含 OneBot token 或账号相关配置，**不要提交**；本仓库 `.gitignore` 已忽略它。不要把这些文件发给别人。

## 排错

| 现象 | 检查 |
|---|---|
| 首次运行提示找不到 config | 双击 `setup.cmd` 或 `一键连接.cmd` 走配置向导；或手动复制 `config.example.json` 为 `config.json` 并填写 |
| 找不到 DSH | 填 `dsh.exe` 的真实路径；`resources\app.asar` 要与安装版本对应 |
| 找不到 SnowLuma / QQ 账号列表为空 | 先启动 SnowLuma 并登录 QQ，确认 `config/onebot_<QQ号>.json` 存在 |
| 监视台显示 QQ 未上线 | 登录所选 QQ，点「一键修复」，看 `logs/supervisor-*.log` |
| 发消息没反应 | 带口令「任务开始」了吗？看 `logs/bridge-*.log` |
| 任务失败 `MISSING_CREDENTIAL` | 打开 DSH 桌面版确认已登录；确认 `config/cred-enable.yml` 生效 |
| 切换账号后未上线 | 登录那个 QQ；或切回原账号 |
| 端口冲突 | 运行 `setup.cmd`；或检查 SnowLuma `config/onebot_*.json` 中每个账号的端口 |
| 任务找不到文件 | 检查 `work/private-<QQ号>/` 下的 `inbox/`、`outbox/`；确认 agent 有权限 |
| 监视台打不开 | 确认桥接在运行；看 `logs/bridge-*.log`；端口被占用时改 `ui.port` |

日志：`logs/bridge-*.log`、`logs/supervisor-*.log`。任务文件：`work/private-<QQ号>/`。

## 安全与隐私

- 桥接默认以 `danger-full-access` 运行 DSH：**agent 能读写本机任意文件**。白名单只加你自己的 QQ。
- 监视台与 OneBot 只监听 `127.0.0.1`，不要把 3000/3001 等端口映射到公网。
- `config.json`、SnowLuma 配置、DSH 凭据、会话、日志、任务文件都只保存在本机；`.gitignore` 排除了 `config.json`、`logs/`、`state/`、`work/`。
- 本仓库不包含任何 API Key、Cookie、token、QQ 号或账号密码。提交前也请自查，不要把自己的 `config.json` 或密钥提交上去。
- 指令口令只防误触，不是安全边界；真正的边界是白名单和本机访问控制。
- 使用 SnowLuma / QQ 非官方方式可能带来账号风险，需自行遵守平台规则。

## 已知限制

- 仅支持 Windows。
- 账号发现 / 启动 / 注入依赖 SnowLuma 的配置文件格式（`onebot_<uin>.json`）；其他 OneBot v11 后端未适配。
- 依赖 DeepSeek Harness 的 headless CLI 与凭据存储实现；DSH 版本变化可能需要调整 `dsh.cli` 或 `config/cred-enable.yml`。
- 监视台默认只在本机（127.0.0.1）；如需手机访问，请自行加安全的内网/隧道方案，并承担暴露风险。
- 同一个 QQ 号的“手机发到我的电脑”流程依赖 QQ 客户端的消息类型，本仓库默认面向“另一个号发给机器人号”的用法。

## 致谢与声明

- 本项目是独立的第三方工具，与腾讯 / QQ、DeepSeek、SnowLuma 均无隶属或合作关系。
- SnowLuma、DeepSeek Harness 的版权与许可归各自作者所有；本项目不包含它们。
- 使用本项目造成的任何数据、账号或法律风险由使用者自行承担。

## License

[MIT](LICENSE)
