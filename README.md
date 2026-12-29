# izoom

自托管的会议与直播系统。媒体转发用 LiveKit，其余自己实现，运行在 Mac Studio 上。

目前完成：

- 会议：主持人登录、即时与预约会议、入会预览、音视频、屏幕共享、画廊/演讲者视图、背景虚化、断线自动重进
- 管理：主持人与联席主持人、等候室、锁定、静音与停止视频、限制发言和共享、移出
- 互动：群聊与私聊、举手、表情、投票
- 录制：720p MP4，回放、下载、分享链接，默认保留 30 天
- 协作：多人白板（会后可查看、导出图片）、共享画面批注、分组讨论
- 直播：观众用单独的链接和密码观看（540p/360p），可聊天、提问、申请发言上台

权限规则在 `packages/shared/src/permissions.ts`，由后端判定；发言和共享由 LiveKit 强制执行。

## 目录

- `apps/web`：React 前端
- `apps/server`：Fastify + SQLite 后端，Node 直接运行 TypeScript，无需编译
- `packages/shared`：前后端共用的类型与校验
- `deploy`：各服务的配置模板和脚本
- `tests/e2e`：多浏览器端到端测试

## 常用命令（在开发机执行）

Studio 上有两套互不影响的环境：正式 `~/izoom`（8443），测试 `~/izoom-test`（8444，端口、数据、录制容器都分开）。

```bash
npm install
npm test                                              # 后端测试
IZOOM_DIR=izoom-test deploy/scripts/deploy.sh         # 部署测试环境
deploy/scripts/deploy.sh                              # 部署正式环境；有人在开会时会拒绝，先自动备份数据库
npm run e2e -- meeting manage program collab                 # 从开发机对测试环境跑浏览器测试
deploy/scripts/e2e-on-studio.sh meeting manage        # 两地网络不好时，改在 Studio 上跑
IZOOM_RESTART=1 deploy/scripts/e2e-on-studio.sh restart   # 开会、录制途中重启服务
IZOOM_LOAD=250 deploy/scripts/e2e-on-studio.sh load       # 250 名观众的服务端压力（不占外网带宽）
deploy/scripts/check-inbound.py <公网IP>               # 从校外探测 TCP 端口转发
IZOOM_PUBLIC=1 IZOOM_DIR=izoom npm run e2e -- public-path  # 从校外验证音视频能否经公网 UDP 直连
```

## 在 Studio 上（`~/izoom`）

```bash
node apps/server/src/cli.ts add <用户名> <显示名称>   # 建主持人账号，密码按提示输入
node apps/server/src/cli.ts passwd <用户名>          # 重设密码
deploy/scripts/services.sh status|restart|stop       # 管理服务
```

密钥在 `.env`，数据、日志和证书在 `data/`，两者都不进仓库。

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

## 端口

| 端口 | 用途 | 监听范围 |
|---|---|---|
| TCP 8443 | 网站与会议信令 | `.env` 的 `SITE_BIND`，测试期只有 Tailscale 地址 |
| UDP 7882 | 音视频 | 所有网卡 |
| TCP 7881 | UDP 不通时的音视频备用通道 | 所有网卡 |
| 7880 / 3100 / 3180 / 6390 | LiveKit 接口、后端、录制合成页、Redis | 本机（7880 测试期另含 Tailscale） |
