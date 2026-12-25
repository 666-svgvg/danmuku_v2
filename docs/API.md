# API

> 说明：`/avatar/<uid>` 支持懒缓存（缓存缺失时按数据库 `face_url` 或房间信息下载并写入 `data/avatars/`）；`/api/channels`、`/api/admin/*`、`/admin/api/*` 返回 `Cache-Control: no-store`。 接口速查


> 以 `app/server.js` 源码为准；接口可能随版本增加。所有返回均为 JSON（`/avatar/<uid>` 为图片）。
> 服务默认监听 `http://127.0.0.1:8788`（`PORT` / `HOST` 可改）。

## 通用约定

- 时间参数：`from`/`to` 为毫秒时间戳；`days` 为天数；`month=YYYY-MM`；`year=YYYY`。
- 常用筛选参数：`uid`（主播 UID）、`union`（分组名）、`limit`/`offset` 分页。
- 响应头：多数接口带 `ETag` 与 `Cache-Control`（大响应 180 秒、实时接口 no-store）；请求带 `Accept-Encoding: gzip` 时大于 1KB 的响应会 gzip 压缩。
- 错误统一返回 `{ "error": "说明" }`，HTTP 状态码 4xx/5xx。

## 站点与基础数据

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/meta` | 站点基础信息 |
| GET | `/api/channels` | 主播列表（含 uid、room_id、uname、group_name、fans_count、face_url 等；face_url 已改写为 `/avatar/<uid>`） |
| GET | `/api/data-range` | 数据最早/最晚时间范围 |
| GET | `/api/freshness` | 数据新鲜度（各任务最近更新时间） |
| GET | `/api/years` | 有数据的年份列表 |
| GET | `/avatar/<uid>` | 主播头像（读服务器本地缓存 `data/avatars/<uid>.img`，不存在返回 404；不访问外网） |
| GET | `/api/data-note` | 首页顶部备注文本（`{ ok, text }`）；管理员在 `/admin` →「配置」页修改（`POST /admin/api/data-note`，写 `config.json` 的 `dataNote`） |

## 实时看板

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/liveboard` | 实时看板：在播列表（同接/峰值/均值/收入/弹幕）+ 近 6 小时同接趋势；服务端缓存 5 秒 |
| GET | `/api/living` | 在播列表 |
| GET | `/api/liveboard/trend`、`/api/stats/live-trend` | 在线同接趋势（`?hours=6`） |

## 场次与弹幕

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/session` | 单场基本信息（`?id=<session_id>`） |
| GET | `/api/session/detail` | 单场详情（`?id=`）：同接/流水/结构/榜单等；服务端缓存 15 秒 |
| GET | `/api/session/insight` | 本场洞察（词云 Top / 粉丝分层 / 盲盒等） |
| GET | `/api/session/replay` | 弹幕回放（`?id=&limit=&offset=&q=&user=&types=`） |
| GET | `/api/session/sc` | 本场 SC 列表 |
| GET | `/api/danmaku` | 弹幕列表（`?id=&limit=&after=&uid=&types=`）；同参数 1.5 秒短缓存 |
| GET | `/api/danmaku/window` | 跨场次/时间窗弹幕 |

## 主播与排行榜

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/board` | 主播总览（`?month=&union=&sort=&dir=`） |
| GET | `/api/board/unions` | 社团（分组）列表与人数 |
| GET | `/api/rank` | 排行榜（`?by=&dir=&from=&to=&days=&month=&union=`） |
| GET | `/api/anchor/history` | 主播详情历史（`?room_id=&days=`） |
| GET | `/api/report/monthly` | 主播月度明细（`?uid=&month=`）；服务端缓存 30 秒 |

> 场次行带 `issue` 字段（`/api/session`、`/api/session/detail`、`/api/report/monthly`）：来自 `recording_issue` 表，形如 `{ flagged, kind, ... }`；`flagged===true && kind==='recording_error'` 表示该场录制不全（前端橙标），无该字段或未命中为正常。

## 报表与统计

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/overview/stats` | 概览页本月统计（`?month=`） |
| GET | `/api/report/overview` | 流水总览（`?month=` 或 `?from=&to=` / `?day=`） |
| GET | `/api/report/monthly-all` | 月度全站按主播汇总 |
| GET | `/api/report/pay` | 付费日报（`?from=&to=`、`?by=&dir=`） |
| GET | `/api/report/day` | 主播日报（`?day=&uid=&union=`） |
| GET | `/api/report/days` | 有数据的日期列表（日报日期条用） |
| GET | `/api/report/table` | 报表页数据（`?type=&month=&union=&metric=&sid=`） |
| GET | `/api/report/yearly` | 年度汇总（`?year=&uid=`） |
| GET | `/api/report/session-full` | 单场完整报表数据（`?sid=`，下播总结/报表用） |

## 用户搜索与明细

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/search` | 综合搜索（`?q=&kind=`：主播 / 场次；按用户搜走 `/api/user/search`） |
| GET | `/api/user/search` | 用户搜索（`?q=&by=uid|nick&from=&to=`），返回 sc / rp / box / gift / rpSender 五块 |
| GET | `/api/user/sessions-detail` | UID 跨场次明细（`?uid=&page=&size=`），含头像 face_url、发言/礼物/SC/舰长/进入统计 |
| GET | `/api/user/detail` | 用户付费明细（`?uid=&type=sc|rp|box|gift|rpSender&from=&to=`；gift / rpSender 带 `skey` 时为该场明细、`page`/`size` 分页） |
| GET | `/api/sc/history` | SC 历史（`?uid=&limit=&offset=&from=&to=`） |

## 盲盒 / 粉丝 / 红包

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/blindbox` | 盲盒盈亏（`?from=&to=&uid=&union=`） |
| GET | `/api/blindbox/anchor`、`/api/blindbox/session` | 盲盒主播/场次明细 |
| GET | `/api/fans/monitor` | 粉丝监控（`?from=&to=`） |
| GET | `/api/fans/overlap` | 粉丝重合度（`?auid=&buid=`） |
| GET | `/api/redpacket` | 红包记录（`?uid=&kind=&limit=&offset=&month=`） |
| GET | `/api/redpacket/winner` | 红包中奖名单 |

## 接口文档规范（重要接口字段示例）

> 参考同类项目的文档组织方式：每个对外接口建议写清 请求方式/参数/返回字段/错误码/鉴权/缓存与隐藏规则；下表列出最常用接口的字段要点。

### GET /api/liveboard（实时看板）

- 参数：无（服务端缓存 5 秒）
- 返回：
  | 字段 | 类型 | 说明 |
  |---|---|---|
  | living[] | array | 在播列表：session_id、uid、uname、face_url、room_id、group_name、title、start_ms、danmaku_count、interaction_count、total_income、pay_user_count、online、peak_online、avg_online |
  | totals | object | { channels, online, danmaku } |
  | trend[] | array | 近 6 小时每 10 分钟桶：bucket、live_channels、total_online |

### GET /api/user/sessions-detail（弹幕搜索 UID 结果）

- 参数：`uid`（必填数字）、`page`（默认 1）、`size`（10~100，默认 20）
- 返回：
  | 字段 | 类型 | 说明 |
  |---|---|---|
  | total | int | 参与过的场次数 |
  | rows[] | array | session_id、start_ms、uname、face_url（`/avatar/<uid>`）、title、status、total_msgs、danmaku（发言数）、gift（礼物金额）、sc（SC 金额）、guard、guard_list、enter（进房次数） |

### GET /api/report/overview（流水总览）

- 参数：`month=YYYY-MM` 或 `from`/`to`（毫秒）或 `day=YYYY-MM-DD`
- 返回：数组，每项包含 uid、uname、face_url、fans_count、group_name、sessions、hours、danmaku、gift、guard、sc、total、hourly、active_days、payers、growth、src

### 通用鉴权 / 缓存 / 错误 /

- 公开页面接口默认无鉴权（私有化部署建议只监听 127.0.0.1；对外时通过 `HOST`、反向代理、管理口令控制）；
- 管理接口 `/admin/api/*` 需先 POST `/admin/login` 拿 `admin_sess` 会话；`/api/admin/*` 需本机直连或同一管理会话；管理口令保存在 `app/admin.key`（`/admin` 页面可改）；
- 隐藏主播（`channel.hidden=1`）不会出现在频道列表与统计结果中，但历史数据保留；
- 缓存：`/api/liveboard` 5 秒、`/api/session/detail` 15 秒、`/api/report/monthly` 30 秒、`/api/danmaku` 1.5 秒；多数接口带 ETag/304，>1KB 响应支持 gzip；
- 错误统一为 `{ "error": "说明" }` + 4xx/5xx 状态码；慢接口（>300ms）会记录到 `logs/slow.log`。

## 管理接口

- `GET /admin`：频道/分组/配置/备份/体检/日志/服务管理页；访问需要管理口令（先登录 `/admin`，口令存于 `app/admin.key`）。
- `/api/admin/*`：管理页使用的接口（频道增删改、分组、配置、备份列表/创建/下载/删除、数据概况、维护 WAL checkpoint/清缓存、日志、服务状态与重启、管理员口令、头像缓存查询/刷新等）。调用方需本机直连或已登录管理会话。
- `GET /api/admin/raw-split/status`：**采集/消费分离**（可选，`install-server.sh --split`）的只读健康：单进程录制（默认）返回 `{ mode: "legacy", available: false }`；分离模式下返回 `mode: "split"`（collector 状态文件是否新鲜、consumer 租约、`raw_frame` 积压、`dm_hot` 是否在涨；带 `healthy` / `reasons` / `warnings`）。只读：不写库、不调 systemctl、不重启任何服务。
- `POST /api/admin/services/{all|web|recorder}/{restart|stop}`：管理页「服务状态」的服务控制（采集/消费分离模式下 `recorder` = `danmaku-split-consumer`，collector 不动）；另有 `POST /api/admin/services/collector/handover`：采集/消费分离下 collector 零断线交接（= `deploy/handover-collector.sh`，仅在 split 模式可用）。
- `/admin`：原管理后台（访客统计、意见、系统监控、服务状态、运行日志）；`/admin/api/*` 仅管理会话可访问。

## 附：全量接口清单（从 `app/server.js` 整理）

> 下列为源码中的路由键（公开页面接口默认 GET；`/api/admin/*` 为管理页的 GET/POST 接口，需本机直连或管理会话；`/admin/api/*` 需 `/admin` 登录会话）。新增接口后以源码为准。

### 公开接口（`/api/*`）

- `/api/__guard`
- `/api/admin/services`
- `/api/analysis/flow`
- `/api/analysis/payers`
- `/api/analysis/sc`
- `/api/anchor/history`
- `/api/anchor/roommap`
- `/api/avatar`
- `/api/blindbox`
- `/api/blindbox/anchor`
- `/api/blindbox/session`
- `/api/board`
- `/api/board/unions`
- `/api/channel`
- `/api/channels`
- `/api/danmaku`
- `/api/danmaku/window`
- `/api/data-note`
- `/api/data-range`
- `/api/fanmedal/status`
- `/api/fans/all`
- `/api/fans/monitor`
- `/api/fans/overlap`
- `/api/fans/trend`
- `/api/feedback`
- `/api/feedback/list`
- `/api/flow/diff`
- `/api/freshness`
- `/api/guard/reconcile`
- `/api/liveboard`
- `/api/liveboard/trend`
- `/api/living`
- `/api/meta`
- `/api/overview/stats`
- `/api/rank`
- `/api/redpacket`
- `/api/redpacket/winner`
- `/api/report/day`
- `/api/report/days`
- `/api/report/fans`
- `/api/report/fans/all`
- `/api/report/live`
- `/api/report/month-days`
- `/api/report/monthly`
- `/api/report/monthly-all`
- `/api/report/overview`
- `/api/report/pay`
- `/api/report/session-full`
- `/api/report/table`
- `/api/report/yearly`
- `/api/sc/history`
- `/api/search`
- `/api/session`
- `/api/session/buckets`
- `/api/session/detail`
- `/api/session/insight`
- `/api/session/replay`
- `/api/session/sc`
- `/api/sessions-detail`
- `/api/admin/admin-key`
- `/api/admin/avatars`
- `/api/admin/avatars/refresh`
- `/api/admin/backups`
- `/api/admin/backups/create`
- `/api/admin/backups/delete`
- `/api/admin/backups/download`
- `/api/admin/channels`
- `/api/admin/channels/add`
- `/api/admin/channels/delete`
- `/api/admin/channels/update`
- `/api/admin/config`
- `/api/admin/data-info`
- `/api/admin/groups`
- `/api/admin/logs`
- `/api/admin/maintenance`
- `/api/admin/raw-split/status`
- `/api/admin/services`
- `/api/admin/status`
- `/api/stats`
- `/api/stats/live-trend`
- `/api/stats/visitor-detail`
- `/api/stats/visitors`
- `/api/user/detail`
- `/api/user/find`
- `/api/user/pick`
- `/api/user/search`
- `/api/user/sessions-detail`
- `/api/years`

### 管理页接口（`/api/admin/*`）

- `/api/admin/admin-key`
- `/api/admin/avatars`
- `/api/admin/avatars/refresh`
- `/api/admin/backups`
- `/api/admin/backups/create`
- `/api/admin/backups/delete`
- `/api/admin/backups/download`
- `/api/admin/channels`
- `/api/admin/channels/add`
- `/api/admin/channels/delete`
- `/api/admin/channels/update`
- `/api/admin/config`
- `/api/admin/data-info`
- `/api/admin/groups`
- `/api/admin/groups/delete`
- `/api/admin/groups/order`
- `/api/admin/groups/rename`
- `/api/admin/logs`
- `/api/admin/maintenance`
- `/api/admin/raw-split/status`
- `/api/admin/services`
- `/api/admin/status`

### 管理后台接口（`/admin/api/*`）

- `/admin/api/backlog`
- `/admin/api/data-note`
- `/admin/api/feedback`
- `/admin/api/flow-diff`
- `/admin/api/gaps`
- `/admin/api/logs`
- `/admin/api/missed`
- `/admin/api/services-status`
- `/admin/api/storage`
- `/admin/api/sysmon`
- `/admin/api/visitor-detail`
- `/admin/api/visitors`
- `/admin/api/visitors-hourly`

## 访客统计排除规则

管理后台 / 访客统计在读取访问日志时会把以下请求排除、不计入访客与页面统计：
- 内网/回环 IP（127.x、10.x、192.168.x、172.16~31.x、100.x）及 `ADMIN_IPS` 环境变量中列出的 IP；
- 最近访问过 `/admin` 或登录过管理后台的 IP（登录成功后其 IP 会加入内存态排除集合，直到进程重启）；
- 所有 `/admin*` 请求；
- 所有 `/avatar/<uid>` 头像图片请求。
其余接口按中文名归类展示；未收录的新接口显示为“接口 xxx”。
