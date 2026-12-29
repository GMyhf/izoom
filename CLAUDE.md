# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

自托管的会议与直播系统：LiveKit 负责媒体转发，其余自己实现。各功能的行为和设计理由写在 `README.md`，`docs/` 里有安装手册、使用说明、开发手册（含接口一览）和压力测试，这里只写改代码时需要知道的事。改了界面文字、命令或配置时，同步改 `docs/`。

## 两台机器

代码在开发机（Linux）上写，服务只在 Mac Studio（SSH 名 `macstudio`）上运行：launchd、`h264_videotoolbox` 转码、MLX 字幕、Ollama 纪要都依赖它。Studio 上有正式环境 `~/izoom`（8443）和测试环境 `~/izoom-test`（8444），脚本用 `IZOOM_DIR` 区分，**部署脚本默认是正式环境，端到端测试默认是测试环境**。

- 也支持 Linux 服务器（没有字幕和纪要），用 `IZOOM_HOST` 指定。平台差异只在这几处：`env.sh`（命令路径）、`services.sh` 转到 `services-linux.sh`（systemd、Podman）、`render.py` 的 `EGRESS_HOST`、`config.ts` 的默认值、`encoder.ts` 挑编码器、`guard-main.ts` 的 `mac` 分支。改服务或容器的启动方式时，两个 `services*.sh` 都要改。
- `.env` 里没有 `INTERNAL_KEY` 就没有字幕，界面靠 `captions.available` 隐藏入口。
- `deploy.sh`、`sync.sh` 用 rsync 同步整个工作区，没提交的改动也会上去。
- 部署会重启服务、中断会议。有人开会时 `deploy.sh` 会拒绝，`FORCE=1` 跳过这个检查。
- 端到端测试跑的是已经部署的测试环境，不是本地代码。改完要先部署测试环境再测。

## 命令

```bash
npm test                                                   # 后端和前端单元测试，约 25 秒，不需要 .env 和 LiveKit
node --test apps/server/test/hub.test.ts                   # 单个文件
node --test --test-name-pattern='等候室' apps/server/test/hub.test.ts   # 按名称
npm run typecheck                                          # 后端和前端 src
npx tsc -p tests/e2e                                       # 端到端测试的类型检查，上一条不包含
npm run build                                              # 前端，输出到 apps/web/dist

IZOOM_DIR=izoom-test deploy/scripts/deploy.sh              # 类型检查 + 单测 + 构建 + 部署到测试环境
npm run e2e -- meeting manage                              # 按文件名挑选；单个用例加 -g '用例名'
deploy/scripts/e2e-on-studio.sh captions                   # 参数相同，改在 Studio 上跑；captions 只能这样跑
```

- 没有配置 lint。
- `playwright` 的任何调用（包括 `--list`）都会先 SSH 到 Studio 读测试环境的地址，设了 `IZOOM_URL` 就不会。
- `restart`、`load`、`public-path` 三组默认跳过，要用环境变量开启，见 README。压力测试的方法和基准数据在 `docs/压力测试.md`。
- 字幕进程的测试在 Studio 上跑：`cd workers/captions && .venv/bin/python -m unittest`。单个用例：`-m unittest test_captions.SegmenterTest`。
- `npm run dev:server` 需要根目录有 `.env`，并能连上 LiveKit；`npm run dev:web` 把 `/api` 代理到本机 3100，`/rtc` 用 `LIVEKIT_DEV_URL` 指定。

## 架构

### 状态以数据库为准

SQLite（`node:sqlite`）是会议状态的唯一来源，进程重启后据此恢复。`hub.ts` 只保存 WebSocket 连接，批注（`ink.ts`）是例外，只在内存里。

- 会议状态：`idle` ↔ `live`，人都走了回到 `idle`，会议号还能用；`ended` 不可恢复。
- `meetings.ts` 的 `setStatus('idle')` 会清掉临时设置和任命。给会议或参会者加临时字段时，要在这里一并重置。
- LiveKit 的 webhook 可能丢失或迟到，不能只靠它：散会由 `app.ts` 的 `sweep` 兜底，录制和直播由 `program.ts` 反复 `reconcile`（把实际状态往库里想要的状态上靠）。
- 表结构改动只能在 `db.ts` 的 `MIGRATIONS` 末尾追加，已有条目不能改。

### 一次入会

`POST /api/join/:number` 过门禁后返回两样东西：`ticket`（本系统的身份凭据，库里只存摘要）和 LiveKit `token`。浏览器用 `ticket` 连 `/api/ws`，用 `token` 连 `/rtc`。断线重进、换组、在等候室等待都靠同一个 `ticket`，身份不变。房间只能由后端创建（LiveKit 关了 `auto_create`），发令牌前先 `ensureRoom`。

观众（`viewer`）不进 LiveKit 房间，走 `/api/watch/:number` 和 HLS；被请上台后才换成参会者。

### 会议内的指令和广播

登录、会议管理、会后记录走 HTTP；会议内的操作都是 WebSocket 指令。加一个指令要改：

1. `packages/shared/src/messages.ts`：`Command`，需要时加 `MeetingState` 或 `ServerMessage`
2. `packages/shared/src/permissions.ts`：权限规则，前后端共用
3. `hub.ts` 的 `#run`：判定权限并写库。`break` 会触发一次全员状态广播，`return` 不会
4. `apps/web/src/room/` 的界面，通过 `useMeeting().send` 发送

`hub.ts` 的 `#broadcast` 给每个人发完整的 `MeetingState`，并按角色删减：观众看不到名单和投票，等候名单和观看密码只给主持人和联席主持人，录制页另有一份。加字段时逐一想清楚谁能看到。白板、光标、批注、字幕不走状态广播，直接转发。

发言和共享的限制除了写库，还要用 `media.setRights` 推给 LiveKit 才真正生效。

分组是独立的 LiveKit 房间，名称为 `会议编号:组号`，用 `roomName` / `parseRoomName` 转换。`participants.room` 决定人该在哪里，客户端看到变化后自己换过去（`MeetingPage.tsx` 的 `followRoom`），没换的由服务器断开。

### 其他进程

- 录制容器（egress）打开 `recorder.html`，它是前端的第二个入口，复用 `room/Stage.tsx`，所以改 `Stage` 会影响录像和直播画面。它靠控制台输出 `START_RECORDING` / `END_RECORDING` 控制起止。
- 字幕进程每秒请求 `/api/internal/captions/poll`，再把结果交给 `/segment`，以 `INTERNAL_KEY` 验证。`/api/internal/*` 和 `/api/livekit/*` 由 Caddy 挡住，不对外。
- 值守 `guard-main.ts` 由 launchd 或 systemd 定时运行，不依赖后端，结果写进 `data/status.json` 供后端读取。
- 录像和直播切片由 Caddy 直接发送，后端只核对权限，所以相关改动要连 `deploy/caddy/Caddyfile.tmpl` 一起看。

### 前端

没有路由库，`App.tsx` 按路径分派：`/j` 入会、`/w` 观看、`/r` 分享的录像、`/b` 白板、`/m` 会议记录。`link.ts` 的 `MeetingLink` 管理 WebSocket、重连和指令回执；`MeetingPage.tsx` 是入会、等候、换组、重连的状态机，持有 LiveKit `Room` 和 `MeetingLink`。

### 测试

`buildApp` 的外部依赖都由参数传入。`apps/server/test/helpers.ts` 用真实的 Fastify 和内存 SQLite，只把 `Media`（LiveKit）、`Encoder`（ffmpeg）、`Llm`（Ollama）换成假实现；给这三个接口加方法时，假实现也要跟上。WebSocket 测试用 `test/client.ts` 的 `start()`、`guest()` 和 `Client`。

## 约定

- 后端由 Node 直接运行 TypeScript，`packages/shared` 也直接导出源码，都不编译：只能用可擦除的语法（不能用 `enum`、构造函数参数属性），相对导入要带 `.ts` / `.tsx` 后缀，只导入类型时用 `import type`。
- 业务错误抛 `HttpError(状态码, 代码, 中文说明)`，说明会原样显示给用户，HTTP 和 WebSocket 都一样。
- 注释、测试名称、提交说明用中文。注释写原因，不复述代码。
- 端到端测试按中文界面文字和无障碍名称定位元素，改按钮文字或标签要同步改 `tests/e2e`。
- 不加载外部资源：CSP 只允许本站，字体和 wasm 由 `apps/web/scripts/copy-assets.mjs` 复制进站点。`board-assets.ts` 必须是页面入口的第一个导入。
- 新增环境变量时改 `config.ts` 和 `.env.example`；模板 `deploy/*/*.tmpl` 用到的变量缺了，`render.py` 会直接报错。端口类的还要改 `init-test-env.sh`，两套环境不能共用。
- 不要去掉根 `package.json` 里对 React 的 `overrides`，否则会装两份 React，会议页崩溃。
