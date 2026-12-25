# 弹幕数据站（danmaku-v2）

**24 小时录制 B站 虚拟主播直播间的弹幕 / 礼物 / 舰长 / SC**，并在本地生成统计与报表页面。

核心就一件事：**从 0 开始录制** —— 连 B站 WebSocket、收事件、落 SQLite、出页面。不依赖任何外部数据。

---

## 先选怎么用（二选一）

| 方式 | 适合 | 怎么开始 | 看哪篇 |
|---|---|---|---|
| **本地版**（自己电脑） | 自己录制自己看，不需要服务器 | 解压后双击 `start.bat`（Windows），或 `cd app && npm install && node index.js` + `node server.js` | [部署指南 · 本地版](./docs/部署指南-本地版.md) |
| **服务器版**（Linux 服务器） | 24 小时录制、给别人访问、域名 + HTTPS | 上传到服务器后执行 `sudo bash deploy/install-server.sh` | [部署指南 · 服务器版](./docs/部署指南-服务器版.md) |

两套用的是同一份代码，只按你选的这一篇做即可；服务器版专属文件在 `deploy/`。

> **说明**：本仓库为开源示例版——不包含真实主播数据、Cookie/密钥或真实历史数据；`app/config.json` 默认是空频道数组，可在 `/admin` 或手动编辑加入要监控的房间。外部历史数据接入是可选扩展（见 [拓展-外部数据](./docs/拓展-外部数据.md)），录制本体不依赖它。服务器一键部署流程只做过简单测试，按服务器版指南操作时请逐项验证。

## 可以交给 AI 帮你部署

两篇部署指南都写成可照抄执行的步骤（命令 + 预期结果），人和 AI 都能用：把本仓库文件夹路径、想用哪种方式（本地版 / 服务器版）告诉你的 AI 助手（能执行命令的 coding agent 等），让它读对应指南并逐步部署、验证即可；涉及域名、安全组、口令等需要人来决定的它会来问你。

---

## 功能

- 连接 B站 WebSocket，实时接收并归档弹幕、礼物、舰长、SC、进房、点赞等事件
- 本地 SQLite 存储（事件压缩分块 + 热区），支持按场次 / 日 / 月 / 年查询
- 自建统计页面：流水总览、主播排行、场次详情、弹幕回放、月度 / 年度报表
- 下播期间（`off-*`）的收入照常计入金额，但不计场次、不计时长
- 可选**采集 / 消费分离**（服务器版，`deploy/install-server.sh --split`）：collector 只连 WS 写原始帧，consumer 做解析入库 —— 房间多 / 弹幕量大时用，见 [部署指南 · 服务器版](./docs/部署指南-服务器版.md)

## 环境要求

- Node.js **24+**（使用内置 `node:sqlite`）
- 依赖 `ws` 与 `https-proxy-agent`（见 `app/package.json`；后者仅 WSS 需要走代理时用到，直连不涉及）

## 快速开始

### Windows 一键启动（推荐）

1. 先安装 Node.js 24+（`node -v` 能输出版本号即可）；
2. 解压仓库后**双击 `start.bat`**：首次运行会自动在 `app/` 执行 `npm install`，然后启动录制器 + 网站并打开页面；
3. 启动后双击 **`打开主站.url`**（`http://127.0.0.1:8788`）看统计页面，双击 **`打开管理页.url`**（`http://127.0.0.1:8788/admin`）管理直播间；
4. 停止服务双击 `stop.bat`（不会删除数据）。

> `.url` 快捷方式会在启动时按实际端口自动改写；改了端口也可以手动在浏览器打开 `http://127.0.0.1:<端口>`。

### 手动启动（任意系统）

```bash
mkdir -p data                       # 数据目录（不随仓库分发）
cd app
npm install
node index.js                       # 录制器（连接 B站 WS 收事件）
node server.js                      # 网站：http://127.0.0.1:8788
```

两个进程可以同时跑；录制器写库、网站读库（SQLite WAL）。

页面打开后，**直播间管理**在 `http://127.0.0.1:8788/admin`（频道编辑/隐藏、分组管理、配置编辑、备份与维护、体检、日志与服务状态；写 `config.json` 后录制器自动热加载）。访问 `/admin` 需要管理口令（本机与远程都一样，首次打开会要求输入；口令保存在 `app/admin.key`，可用 `cat app/admin.key` 查看，登录后可在 `/admin` 里修改）。

### 在自己电脑上跑（Windows / macOS / Linux 都行）

- **不需要公网服务器**：`server.js` 默认只监听本机回环地址 `127.0.0.1:8788`，浏览器打开 `http://127.0.0.1:8788` 就是一个本地网页（不依赖外网 CDN、不加载外部资源）；其他电脑/手机访问不到
- 端口可改：`app/config.json` 的 `"port"` 或环境变量 `PORT`（优先级：环境变量 > config > 8788）；监听地址用 `"host"` / 环境变量 `HOST` 改（默认 `127.0.0.1`，要对外提供才设 `0.0.0.0`）。`launcher.js` 启动时会自动把根目录 `.url` 快捷方式改到实际端口
- 录制器必须能访问 B站（联网收弹幕数据）；查看页面本身不需要外网
- Windows 上：`mkdir data` 后用 cmd/PowerShell 执行 `cd app` → `npm install` → 开两个窗口分别 `node index.js` / `node server.js`
- 也可以用 `node app/launcher.js start`（Windows 一键启动：后台起两个进程并打开浏览器；`stop` 停止、`open` 打开页面）
- 数据默认在 `<项目根>/data/v2.db`，可用环境变量 `DB_PATH` 改；首次启动自动建表
- 不需要 systemd / sudo；管理页里的服务状态在非 Linux 平台会返回空

### 服务器部署（可选）

- 用 systemd 或 pm2 之类守护两个进程：`node index.js`、`node server.js`
- 仓库自带服务器版一键脚本：`sudo bash deploy/install-server.sh`（systemd 守护 web + recorder）；房间很多时可用 `--split` 启用采集/消费分离模式
- 服务器要供外网访问：设 `HOST=0.0.0.0`（或走 nginx 反代到 `127.0.0.1:8788`），并用 `PORT` 环境变量改端口；B站登录看下面「B站登录（SESSDATA，可选，建议用小号）」（不设=匿名连接）
- 本机/内网看不需要任何域名/安全组；要对外提供才需要反代与 HTTPS

## 配置

`app/config.json`（默认 `channels` 为空数组；下面是带示例频道的格式）：

```json
{
  "channels": [
    { "uid": 10000001, "room_id": 20000001, "uname": "示例主播A", "group": "示例分组" }
  ],
  "port": 8788,
  "host": "127.0.0.1",
  "snapshotLiveSec": 180,
  "snapshotIdleSec": 600
}
```

- `uid`：主播 UID（B站用户号）
- `room_id`：直播间号
- `uname`：显示名
- `group`：分组（可选）
- `snapshotLiveSec`：有主播在播时状态快照间隔（秒），默认 180
- `snapshotIdleSec`：无人在播时的间隔（秒），默认 600
- `groupOrder`（可选）：分组排序数组，如 `["分组A", "分组B"]`；不填则按名字排、空分组最后
- `nameAlias`（可选）：外部数据源里的主播名映射，如 `{ "旧名": "当前名" }`
- `port`（可选）：网站端口，默认 8788；环境变量 `PORT` 优先
- `host`（可选）：监听地址，默认 `127.0.0.1`（仅本机）；服务器对外设 `0.0.0.0`；环境变量 `HOST` 优先

### 怎么添加一个直播间

1. 浏览器打开直播间 `https://live.bilibili.com/<room_id>` —— 地址里的数字就是 `room_id`
2. 点主播头像进空间 `https://space.bilibili.com/<uid>` —— 地址里的数字就是 `uid`
3. 在 `app/config.json` 的 `channels` 数组里加一行：
   `{ "uid": <uid>, "room_id": <room_id>, "uname": "名字", "group": "分组" }`
4. 保存即可 —— 录制器会监视 `config.json` 热加载（新增会连上、删除会断开），不用重启

也可以在管理页添加：打开 `http://127.0.0.1:8788/admin` →「频道管理」填写直播间号或 UID（可同时指定分组），保存后会校验并写入配置、自动抓取主播头像；删除/隐藏/改分组同样在「频道管理」里完成。

> 仓库里的 `app/config.json` 默认 `channels: []`（空数组，不连接任何房间）；按上面方式或通过 `/admin` →「频道管理」添加你要监控的直播间。

环境变量：

| 变量 | 作用 | 默认 |
|---|---|---|
| `PORT` | 网站端口 | `8788` |
| `HOST` | 网站监听地址 | `127.0.0.1` |
| `SESSDATA` | B站登录 Cookie（可选；不设=匿名连接，B站会把弹幕 uid 置 0、昵称打码 → 按用户的统计为空，见下面「B站登录（SESSDATA，可选，建议用小号）」） | 空 |
| `CONFIG` | 配置文件路径 | `app/config.json` |
| `DB_PATH` | SQLite 数据库路径 | `<项目根>/data/v2.db` |
| `ADMIN_IPS` | 逗号分隔的 IP 列表；列在其中的 IP 不计入访客统计（内网/回环以及最近登录过 `/admin` 的 IP 也会自动排除） | 空 |
| `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` | 可选：B站 HTTPS 与 WebSocket 走系统代理（不设=直连；`NO_PROXY` 列出的主机不走代理） | 空 |

### B站登录（SESSDATA，可选，建议用小号）

不登录也能录（匿名连接），但 **B站对匿名连接会把弹幕的 `uid` 置 0、昵称打码（`炎***`）** ——
弹幕条数、SC、舰长照常，但「弹幕构成 / 发言用户 Top5 / 用户结构」这类**按用户统计的数据会是空的**。
想要完整数据，配一个 B站账号的 SESSDATA（**建议用小号**）：

1. 浏览器登录 B站（**建议用小号**，SESSDATA 等同于账号登录凭证）；
2. F12 → 应用(Application) → Cookie → `https://www.bilibili.com` → 复制 `SESSDATA` 的值；
3. 保存（三选一）：`node app/save-sessdata.js "你复制的SESSDATA"`（自动写 `app/settings.json` 并设 600 权限）；
   或手写 `app/settings.json`：`{ "sessdata": "…" }`（`chmod 600`，已在 `.gitignore`）；
   或设环境变量 `SESSDATA=...`（环境变量优先）；
4. 重启录制器 → 日志里出现 `[登录] ✅ SESSDATA 有效（来源: file）| 账号: xxx` 就成了。

- **用小号**：SESSDATA 等于账号登录态，泄露等于账号被登录；不要发群里、不要提交仓库。
- 失效/过期会自动降级为匿名（日志 `[登录] ❌ SESSDATA 无效 … 已自动降级为匿名模式`），重新复制一次覆盖再重启即可。
- 采集/消费分离模式（服务器版 `--split`）：collector 与 consumer 用的是同一个 `app/settings.json`；改完 consumer 直接 `systemctl restart danmaku-split-consumer`，collector 用 `deploy/handover-collector.sh` 重启（别 `systemctl restart`）。

## 目录结构

```
app/                     运行程序
├── index.js             录制器（连 B站 WS 收事件）
├── server.js            网站服务（默认端口 8788）
├── launcher.js          启停逻辑
├── config.json          监控主播列表
├── package.json         依赖（ws、https-proxy-agent）
├── save-sessdata.js     B站登录小工具（把 SESSDATA 写进 app/settings.json）
├── lib/                 录制器侧模块（bili / parser / recorder / active / cutover / db …）
└── public/              前端页面
lib/                     公共模块（codec / store / schema / stats / archive …）
deploy/                  服务器版部署文件（systemd 单元、install-server.sh、upgrade.sh、serverctl.sh、split-collector.sh、handover-collector.sh）
tools/                   运维 / 数据修复脚本（cron 用：备份、清理、聚合、索引 …）
docs/                    技术文档
LICENSE                  GPL-3.0
```

## 更新到新版本

- 管理页 `/admin` 标题栏右侧有版本号（如 `v2026.12.25`），`GET /api/meta` 也返回 `version`。
- git 装的：`git pull` → `cd app && npm install --omit=dev` → 重启；
- 下载 ZIP 的：用新版的 `app/ lib/ tools/ deploy/ docs/` 覆盖旧的（**保留** `data/`、`app/config.json`、`app/admin.key`）；
- 服务器版一键：`sudo bash deploy/upgrade.sh <新版本目录>`（先备份库、再覆盖、装依赖、校验、重启、验版本）。
- 细节和回退方法见 [更新指南](./docs/更新指南.md)。

## 文档

| 文档 | 内容 |
|---|---|
| [架构原理](./docs/架构原理.md) | 数据流、存储结构、协议、模块职责、性能 |
| [部署指南 · 本地版](./docs/部署指南-本地版.md) | 在自己电脑上直接运行 |
| [部署指南 · 服务器版](./docs/部署指南-服务器版.md) | Linux 服务器部署（阿里云 SWAS、systemd、nginx）|
| [数据口径](./docs/数据口径与特殊规则.md) | 金额、单位、时间、舰长、盲盒口径 + 特殊规则速查（改代码前必读）|
| [重建站施工图](./docs/重建站施工图.md) | 从零重建系统的步骤与坑 |
| [拓展-外部数据](./docs/拓展-外部数据.md) | **可选**：如何自行接入外部历史数据（录制本体不需要）|
| [参考-千秋对照](./docs/参考-千秋对照.md) | 与 VR_douchong 的对照：哪些参考了设计、哪些做了调整、哪些是本项目自己完成 |
| [API 接口速查](./docs/API.md) | 公开接口与管理接口的参数、返回、鉴权与缓存 |
| [开发与检查](./docs/开发与检查.md) | 环境、启动、检查、备份/日志/头像脚本、服务器更新注意事项 |
| [更新指南](./docs/更新指南.md) | 已装好的旧版怎么升到新版（git / ZIP 覆盖 / 服务器一键 upgrade.sh）|
| [历史修改记录](./docs/历史修改记录.md) | 主要改动（按时间倒序） |

## 参考来源

- [VR_douchong（QianQiuZy）](https://github.com/QianQiuZy/VR_douchong)
- [danmakus](https://danmakus.com/) — 参考其事件块压缩存储格式（紧凑 blob）
- 详细对照（哪些参考了设计、哪些做了调整、哪些是本项目自己完成）：[参考-千秋对照](./docs/参考-千秋对照.md)

## 开源协议

GNU General Public License v3.0 — 见 [LICENSE](./LICENSE)。

> 说明：GPL-3.0 允许使用、修改和商用，但分发修改后的版本需要同样以 GPL-3.0 开源并保留协议声明。

### 参考与许可说明

- 本项目在设计上参考了 [VR_douchong](https://github.com/QianQiuZy/VR_douchong)（QianQiuZy，`GPL-3.0-or-later`）的部分思路与协议用法，详见 [参考-千秋对照](./docs/参考-千秋对照.md)；
- 本项目**未使用也未包含 VR_douchong 的官方数据集**（其官方数据集单独采用 CC BY-NC-SA 4.0 许可）；仓库内不包含任何真实直播数据，录制数据由使用者自行采集、自行保管；
- 第三方依赖保留各自原有许可证；如后续自行接入外部数据，请遵守该数据来源的许可与使用条款。
