# izoom

自托管的会议与直播系统。媒体转发用 LiveKit，其余自己实现，运行在 Mac Studio 上。也能装在 Linux 服务器上，但没有字幕和纪要。

目前完成：

- 会议：主持人登录、即时与预约会议、入会预览、音视频、屏幕共享、画廊/演讲者视图、背景虚化、断线自动重进并恢复麦克风和摄像头、低配电脑的省电模式
- 管理：主持人与联席主持人、等候室、锁定、静音与停止视频、限制发言和共享、移出
- 互动：群聊与私聊、举手、表情、投票
- 录制：720p MP4，回放、下载、分享链接，默认保留 30 天
- 协作：多人白板（会后可查看、导出图片）、共享画面批注、分组讨论
- 字幕与纪要：实时字幕（分清说话人），会后自动写出纪要，文字稿和纪要都能改、能导出；全部在本机处理
- 直播：观众用单独的链接和密码观看（540p/360p），可聊天、提问、申请发言上台

权限规则在 `packages/shared/src/permissions.ts`，由后端判定；发言和共享由 LiveKit 强制执行。

## 文档

- [安装手册](docs/安装手册.md)：从零装到一台 Mac 或 Linux 服务器上，配置、升级、日常维护
- [使用说明](docs/使用说明.md)：参加会议、观看直播、主持、录像与纪要、恢复数据
- [开发手册](docs/开发手册.md)：结构、关键机制、常见改动、测试、接口
- [压力测试](docs/压力测试.md)：能容纳多少人，实测数据，怎么自己测

## 目录

- `apps/web`：React 前端
- `apps/server`：Fastify + SQLite 后端，Node 直接运行 TypeScript，无需编译
- `workers/captions`：字幕进程（Python），本机 Whisper 识别
- `packages/shared`：前后端共用的类型与校验
- `deploy`：各服务的配置模板和脚本
- `tests/e2e`：多浏览器端到端测试
- `tests/load`：压力测试用的模拟观众和参会者

## 常用命令（在开发机执行）

Studio 上有两套互不影响的环境：正式 `~/izoom`（8443），测试 `~/izoom-test`（8444，端口、数据、录制容器都分开）。

```bash
npm install
npm test                                              # 后端和前端单元测试
IZOOM_DIR=izoom-test deploy/scripts/deploy.sh         # 部署测试环境
deploy/scripts/deploy.sh                              # 部署正式环境；有人在开会时会拒绝，先自动备份数据库
npm run e2e -- meeting manage program collab saver           # 从开发机对测试环境跑浏览器测试
deploy/scripts/e2e-on-studio.sh meeting manage        # 两地网络不好时，改在 Studio 上跑
IZOOM_HOST=<SSH 名称> deploy/scripts/…                 # 上面几个脚本改对另一台服务器执行，例如 Linux
deploy/scripts/e2e-on-studio.sh captions              # 字幕与纪要，要用 macOS 的语音合成，只能在 Studio 上跑
IZOOM_RESTART=1 deploy/scripts/e2e-on-studio.sh restart   # 开会、录制途中重启服务
IZOOM_LOAD=250 deploy/scripts/e2e-on-studio.sh load       # 250 名观众的服务端压力（不占外网带宽）
IZOOM_PEOPLE=19 deploy/scripts/e2e-on-studio.sh load      # 20 人互动会议的服务端压力
deploy/scripts/check-inbound.py <公网IP>               # 从校外探测 TCP 端口转发
IZOOM_PUBLIC=1 IZOOM_DIR=izoom npm run e2e -- public-path  # 从校外验证音视频能否经公网 UDP 直连
```

## 在 Studio 上（`~/izoom`）

```bash
node apps/server/src/cli.ts add <用户名> <显示名称>   # 建主持人账号，密码按提示输入
node apps/server/src/cli.ts passwd <用户名>          # 重设密码
deploy/scripts/services.sh status|restart|stop       # 管理服务
deploy/scripts/restore.sh data/backup/daily/<文件>   # 用备份恢复数据库，先显示两边各有多少内容再确认
```

密钥在 `.env`，数据、日志和证书在 `data/`，两者都不进仓库。

## 值守与备份

`apps/server/src/guard-main.ts` 由 launchd（Linux 上是 systemd 定时器）每 5 分钟运行一次，不依赖后端：

- 每天 4 点后备份一次数据库到 `data/backup/daily/`，关机错过了就开机后补。先检查完整再压缩，全部成功才算数。保留最近 30 份，更早的每月一份，共 12 个月。
- `.env` 里设了 `BACKUP_DIR` 就再复制一份过去，目录要事先建好。只有本机一份时，磁盘坏了备份也没了。录像不在备份范围内。
- 日志超过 20 MB 压缩存档，各留 5 份。
- 每次开机后替用户打开一次 Docker，录制容器停了会拉起来。Linux 上容器由 systemd 负责拉起，值守只检查。
- 后端、音视频、网站、字幕、Docker 或备份出问题，隔 2 分钟以上仍未恢复就写进 `data/status.json`，显示在主持人首页，并在 Studio 上弹出通知（测试环境和 Linux 不弹）。

## 录制与直播怎么工作

每场会议最多一路画面合成（LiveKit egress，跑在 Docker 里），持续把 2 秒一段的切片写到 `data/program/`。直播由 ffmpeg 硬件转码成两档，录像在停止后由切片无损拼成 MP4。控制逻辑在 `apps/server/src/program.ts`，人数闸门在 `bandwidth.ts`，按 `.env` 的 `UPLINK_MBPS` 计算。

- Docker Desktop 没有运行时，会议照常，录制和直播不可用。
- 同时最多约两场会议能录制或直播，受 Docker 虚拟机的 4 个 CPU 限制。
- 生成失败的录像会保留切片，直到录像被删除或到期。

## 白板、批注和分组

- 白板用 Excalidraw，按元素版本合并，存在 `boards` 表。字体随站点发布；构建时会去掉库自带的境外备用地址（`vite.config.ts`）。
- 批注按共享画面的比例坐标保存，只在内存里，换一次共享就清空。
- 每个分组是一个单独的 LiveKit 房间（`会议编号:组号`），去哪个房间由后端决定。录制和直播只包含主会场；主会场没人时录制会暂停。
- `package.json` 的 `overrides` 用来保证只装一份 React，去掉会导致会议页崩溃。

## 字幕与纪要

- `workers/captions` 每秒问一次后端哪些会议要字幕，以隐身身份进房间，逐人识别。先用 Silero VAD 切句：没人说话时不送去识别，否则 Whisper 会编出“请点赞订阅”之类的句子，`text.py` 里还有一道过滤。
- 模型是 `whisper-large-v3-turbo`（MLX），要求已经在 Studio 的 Hugging Face 缓存里，不联网下载。15 分钟没人说话会释放内存。
- 专有名词存在主持人账号上，识别和纪要都会参考，对术语的准确度影响很大。
- 纪要由后端调用本机 Ollama（`MINUTES_MODEL`，默认 `deepseek-r1:14b`），分三步：要点、决议和待办、对照原文复查待办。散会后排队，没有会议在用字幕时才开始。
- 识别跟不上时（显卡被别的任务占用等）先停掉中间结果，只出定稿；积压时把同一个人相邻的几句合并识别，日志里会写“合并 N 句”。
- 只记录主会场。声音不写磁盘，只保存文字。

```bash
cd workers/captions && .venv/bin/python -m unittest            # 切句、过滤、排队（在 Studio 上）
IZOOM_REAL_MODEL=1 .venv/bin/python -m unittest                # 加上真实模型
node tests/minutes/try.ts [模型]                                # 用示例会议试写一份纪要，人工看质量
```

## 背景虚化

逐帧在页面主线程里计算，没有显卡加速的电脑会被占满、整个页面点不动。`apps/web/src/blur-guard.ts` 按每帧耗时判断，带不动就自动关掉；没跑稳页面就没了的，下次打开不再自动开启。

## 省电模式

视频设置里可选自动、始终开启、不使用。开启后摄像头只发一路 360p，共享屏幕时再降到 180p，别人的画面也收低一档，背景虚化停用；共享的文字清晰度不变，帧率降低。自动模式在四线程及以下的电脑上入会就开启，其他电脑持续吃力约 12 秒才开启，判断在 `apps/web/src/load-guard.ts`，执行在 `room/useSaver.ts`。

## 断线与散会

- LiveKit 彻底重连后会重新发布麦克风和摄像头，失败时原本没有任何提示。`room/useRecovery.ts` 在重连后核对一遍，没恢复就重试，仍不行再告诉本人。
- “结束全部会议”走会议里一直连着的 WebSocket，不通才改用普通请求；所有人收到结束原因后立即退出，不等音视频断开。
- 网站不开 HTTP/3：路由器只转发网页的 TCP 端口。

## 端口

| 端口 | 用途 | 监听范围 |
|---|---|---|
| TCP 8443 | 网站与会议信令 | `.env` 的 `SITE_BIND`，测试期只有 Tailscale 地址 |
| UDP 7882 | 音视频 | 所有网卡 |
| TCP 7881 | UDP 不通时的音视频备用通道 | 所有网卡 |
| 7880 / 3100 / 3180 / 6390 | LiveKit 接口、后端、录制合成页、Redis | 本机（7880 测试期另含 Tailscale） |

## 许可证

[MIT](LICENSE)。`workers/captions/silero_vad.onnx` 来自 [Silero VAD](https://github.com/snakers4/silero-vad) v6.3，也是 MIT，许可证原文在同目录的 `LICENSE-silero-vad`。
