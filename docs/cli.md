# `kodama` CLI 命令文档

`kodama` 是本项目的唯一管理入口：启动服务、迁移数据库、管理频道与消息、查看媒体缓存与更新队列、运行诊断。

## 调用方式

```bash
# 已安装（package.json 的 bin，全局或 pnpm 链接后直接可用）
kodama <command> [options]

# 源码 / 仓库内（需要先 pnpm build）
node dist/cli.js <command> [options]

# 本地开发时读取 .env 文件（Node 22 自带 --env-file）
node --env-file=.env dist/cli.js <command> [options]

# Docker 容器内（compose 服务名为 koharu）
docker compose exec koharu node dist/cli.js <command> [options]
docker compose run --rm koharu node dist/cli.js <command> [options]
```

> 说明：`kodama` 本身不会自动读取 `.env`；请用 `--env-file=.env`、`export $(cat .env | xargs)`，或在 compose 里通过 `env_file` 注入。所有命令只读取各自需要的环境变量（见各命令说明）。

## 全局选项

| 选项 | 说明 |
| --- | --- |
| `-h`, `--help` | 打印帮助并退出（`kodama help` 等价） |
| `-v`, `--version` | 打印版本号并退出 |
| `--json` | 输出机器可读的 JSON（仅 `channel add/list`、`media status`、`updates list` 支持） |

## 通用约定

- 退出码：`0` 成功；`1` 失败（参数错误、资源不存在、校验失败、doctor 有严重项失败）。
- 错误信息输出到 stderr，格式 `Error: <message>`。
- 除 `migrate`/`doctor` 外，所有涉及数据库的命令启动时会自动执行未完成的迁移。
- 所有时间均为 UTC ISO 8601 字符串（如 `2027-01-01T09:00:00.000Z`）。

---

## `kodama serve`

启动 HTTP API，并在同一进程内启动 Telegram 采集 worker 和媒体下载 worker。

```bash
kodama serve [--port <port>] [--no-worker]
```

| 选项 | 说明 |
| --- | --- |
| `--port <port>`（`-p`） | 覆盖环境变量 `PORT`（默认 3000） |
| `--no-worker` | 只提供 HTTP，不启动采集/媒体 worker（适合另一个进程跑 `kodama worker` 的场景） |

启动时自动执行 SQLite 迁移。HTTP 监听 `0.0.0.0:<port>`。

需要的环境变量：

| 变量 | 必需 | 说明 |
| --- | --- | --- |
| `PUBLIC_ORIGIN` | 是 | 对外 canonical 地址（HTTPS，localhost 可用 http） |
| `TELEGRAM_BOT_TOKEN` | 是 | Bot token；worker 用它采集和下载媒体 |
| `DATABASE_PATH` | 否 | SQLite 路径，默认 `./data/koharu.sqlite` |
| `PORT` | 否 | 默认 3000 |
| `PUBLIC_CORS_ORIGINS` | 否 | 允许跨域的精确 origin，逗号分隔 |
| `PUBLIC_RATE_LIMIT_MAX` / `PUBLIC_RATE_LIMIT_WINDOW_SECONDS` | 否 | 默认 120 / 60 |
| `TRUST_PROXY` | 否 | `true` 时信任 `X-Forwarded-For` 第一跳 |
| `KOHARU_WORKER_ENABLED` | 否 | `false` 等价于 `--no-worker` |
| `S3_ENDPOINT` / `S3_BUCKET` / `S3_KEY` / `S3_SECRET` | 否 | 四项全有才启用媒体缓存 |
| `S3_REGION` / `S3_PREFIX` / `S3_FORCE_PATH_STYLE` / `S3_ALLOW_INSECURE` | 否 | 见 `.env.example` |
| `MEDIA_PUBLIC_BASE_URL` | 否 | 设置后媒体 URL 返回该基址下的直链 |

行为：

- 收到 `SIGINT` / `SIGTERM` 时优雅停止 HTTP 服务并关闭数据库后退出（退出码 0）。
- worker 遇到致命错误（如 Bot token 无效、数据库已绑定到另一个 Bot）会记录日志并停止服务，退出码 1（容器会自动重启）。

示例：

```bash
node --env-file=.env dist/cli.js serve
node --env-file=.env dist/cli.js serve --port 8080 --no-worker
```

---

## `kodama worker`

只运行采集 worker（`getUpdates` 轮询 + 待处理更新入库 + 媒体下载上传），不启动 HTTP 服务。

```bash
kodama worker
```

需要的环境变量：`TELEGRAM_BOT_TOKEN`、`DATABASE_PATH`（可选）、`S3_*`（可选，启用媒体下载）。不需要 `PUBLIC_ORIGIN`。

收到 `SIGINT` / `SIGTERM` 优雅退出（退出码 0）。单个实例运行即可；同一个 Bot 不要同时跑两个 `getUpdates` 消费者。

---

## `kodama migrate`

创建或升级 SQLite 数据库结构（幂等）。

```bash
kodama migrate
```

- 需要：`DATABASE_PATH`（可选，默认 `./data/koharu.sqlite`）；目录不存在会自动创建。
- 输出示例：
  - 首次：`Migrated database schema v0 -> v1: ./data/koharu.sqlite`
  - 已是最新：`Database schema is up to date (v1): ./data/koharu.sqlite`

`serve` 和 `worker` 启动时都会自动迁移，一般不需要单独执行。

---

## `kodama channel`

管理 Telegram 频道白名单。只有白名单内且已启用的频道，其消息才会入库；未知频道的 update 会被直接丢弃（只推进 Bot 级 offset）。

### `kodama channel add --telegram-id <id>`

```bash
kodama channel add --telegram-id -1001234567890 [--json]
```

- `--telegram-id`（必填）：Telegram 频道数字 ID，必须是负数（`-100...` 开头，可通过各种 Telegram ID 工具或转发消息给机器人获取）。
- 执行内容：
  1. 调用 `getMe`，并把数据库绑定到该 Bot 的 numeric ID（首次绑定后不能换 Bot，换 Bot 会报错）；
  2. 调用 `getChat` 读取频道标题、username 与关联讨论组 `linked_chat_id`（评论功能用；因此 Bot 需要能访问该频道，建议先把它设为频道管理员）；
  3. 写入白名单并启用，生成一个稳定的 suite channel UUID。
- 输出（文本）：

```text
Added channel 某频道 (-1001234567890)
  id:       019bf894-2b6c-7b18-bd70-0ad6349a4af1
  username: some_channel
  enabled:  true
```

- `--json` 输出单个对象：

```json
{
  "createdAt": "2027-01-01T09:00:00.000Z",
  "enabled": true,
  "id": "019bf894-2b6c-7b18-bd70-0ad6349a4af1",
  "lastMessageAt": null,
  "linkedChatId": "-1003965744503",
  "messageCount": 0,
  "telegramChatId": "-1001234567890",
  "title": "某频道",
  "updatedAt": "2027-01-01T09:00:00.000Z",
  "username": "some_channel"
}
```

- 常见错误（退出码 1）：
  - `Missing required option --telegram-id`
  - `Telegram channel ID must be a negative integer ...`
  - `Channel -100... already exists`
  - `Database is already bound to Telegram bot ...`（换过 Bot token）
  - Telegram API 报错（Bot 不在频道里、token 无效等）

### `kodama channel list`

```bash
kodama channel list [--json]
```

- 文本输出表格列：`ID`、`TELEGRAM ID`、`ENABLED`、`MESSAGES`、`LAST MESSAGE`、`TITLE`、`USERNAME`。
- 每个 `ChannelListItem` 还带 `linkedChatId`（关联讨论组的 chat id，没有则为 `null`）。
- `--json` 输出 `{ "items": ChannelListItem[] }`，字段同 `channel add --json`。
- 没有任何频道时文本输出提示，退出码仍为 0。

### `kodama channel enable --telegram-id <id>` / `kodama channel disable --telegram-id <id>`

```bash
kodama channel enable  --telegram-id -1001234567890
kodama channel disable --telegram-id -1001234567890
```

- `disable` 只停止未来采集，不删除已归档消息；停用期间的 update 会随 Bot 级 offset 推进而不再补回。
- 重新 `enable` 后恢复采集。
- 频道不存在时报错并退出码 1。
### `kodama channel refresh [<chatId>] [--json]`

```bash
kodama channel refresh                         # 刷新全部频道
kodama channel refresh -1001234567890 [--json] # 只刷新一个频道
```

- 重新调用 `getChat`，把频道的 `title`、`username`、`linked_chat_id`（关联讨论组，评论采集用）同步进数据库。
- 不传 `<chatId>` 时刷新数据库里的全部频道；也可以写 `--telegram-id <chatId>`。
- 例如刚在 Telegram 里给频道开了讨论组、或改了频道 username 后跑一次即可（`--json` 输出 `{ changed, linkedChatId, telegramChatId, title, username }` 或 `{ items: [...] }`）。
- 频道不存在退出码 1。

---

## `kodama message`

软隐藏/恢复归档消息（tombstone）。隐藏后的消息：

- 不出现在 `/api/v1/messages`、`/api/v1/messages/latest`、`/api/v1/search/messages`、RSS、前后文导航中；
- 详情返回 `404 message_not_found`，媒体 `/api/v1/media/<id>` 也返回 404；
- 数据仍保留在数据库中，`unhide` 可完整恢复；message id 不变。

### `kodama message hide <message-id> [--reason "<text>"]`

```bash
kodama message hide 019bf895-0e70-7881-83b3-471b8dbb1b33 --reason "spam"
```

- `<message-id>`：suite message UUID（来自公开 API 的 `id` 字段）。
- `--reason`：可选，记录到数据库 `tombstone_reason` 列（不对外公开）。
- 已隐藏时输出 `Message ... is already hidden.`（退出码 0）；消息不存在退出码 1。

### `kodama message unhide <message-id>`

```bash
kodama message unhide 019bf895-0e70-7881-83b3-471b8dbb1b33
```

- 恢复被隐藏的消息。未隐藏时输出 `Message ... is not hidden.`（退出码 0）。

---

## `kodama reactions`

表情回应（reactions）相关命令。实时回应由 Bot 的 `message_reaction_count` 更新自动入库；该命令用于给历史消息补录回应。

### `kodama reactions backfill [--channel <chatId>] [--json]`

```bash
kodama reactions backfill
kodama reactions backfill --channel -1001234567890
kodama reactions backfill --json
```

- 服务端抓取 `https://t.me/s/<username>` 页面（用 `?before=<id>` 向更早翻页，默认最多 20 页；翻到数据库里最旧的一条消息即停），解析 `tgme_widget_message_reactions` 块，按 `data-post` 的消息 id 对齐 `messages.telegram_message_id`，**全量替换**写入 `message_reactions`（幂等；页面上没有回应的已覆盖消息会被清空）。
- 翻页没覆盖到的数据库消息（太旧等）会回退抓单帖 `https://t.me/<username>/<id>?embed=1`（默认每个频道最多 50 次）。仍取不到的消息保持原样不动，计入 `messagesUnavailable`。
- 每次请求之间有 500ms 节流；页面请求失败（网络错误/非 200/超时 15s）不会中断整体，也会跳过该消息。
- 只对配置了公开 `username` 的频道有效；没 username 的频道会出现在 `skipped` 里并说明原因。
- `--channel <chatId>`：只处理指定 telegram chat id 的频道（找不到时退出码 1）。
- `--json` 输出汇总对象：

```json
{
  "channels": [
    {
      "channelId": "019bf894-...",
      "error": null,
      "messagesUnavailable": 0,
      "messagesUpdated": 3,
      "messagesWithReactions": 1,
      "pagesFetched": 1,
      "postsScanned": 20,
      "requests": 1,
      "telegramChatId": "-1001234567890",
      "title": "塔罗会",
      "username": "kemiaoshuoshuo"
    }
  ],
  "skipped": []
}
```

- 文本输出为同样内容的表格汇总（列：`CHANNEL`、`USERNAME`、`UPDATED`、`WITH REACTIONS`、`UNAVAILABLE`、`PAGES`、`REQUESTS`）。
- 退出码：`0` 成功；`1` 用法错误、指定的 `--channel` 不存在、或某个频道处理出错（`error` 非空，同时打印到 stderr）。

---

## `kodama media`

查看和重试媒体缓存。仅在配置了 S3（`S3_ENDPOINT`、`S3_BUCKET`、`S3_KEY`、`S3_SECRET` 四项齐全）时才有实际作用。

### `kodama media status`

```bash
kodama media status [--json]
```

- 文本输出：

```text
ready:       12 (5242880 bytes)
pending:     0
unavailable: 3
```

- `--json`：

```json
{
  "counts": { "pending": 0, "ready": 12, "unavailable": 3 },
  "enabled": true,
  "readyBytes": 5242880
}
```

- `enabled` 表示 S3 是否已配置；未配置时仍会列出历史计数，但所有公开媒体均为不可用。
- `readyBytes` 是当前 `ready` 媒体对象的字节数合计。

### `kodama media retry <media-id>` / `kodama media retry --all`

```bash
kodama media retry 019bf895-0e70-7881-83b3-471b8dbb1b34
kodama media retry --all
```

- 把 `unavailable` 的媒体重新排队为 `pending`，worker 会重新调用 Telegram `getFile` 下载并上传 S3。
- 单个 ID：只支持 `photo` / `animation` / `video` 且带 Telegram file id 的媒体，否则报错退出码 1；ID 不存在退出码 1。
- `--all`：批量重置所有 `unavailable` 且可缓存的媒体，输出 `Queued N media item(s) for retry.`
- 媒体存储未启用时报错退出码 1。

---

## `kodama updates`

查看和管理 Telegram 更新队列（`getUpdates` 收到但还没成功入库的更新）。

### `kodama updates list`

```bash
kodama updates list [--status pending|blocked|skipped] [--json]
```

- `--status` 可选，过滤状态；不传则列出全部。
- 文本表格列：`UPDATE ID`、`CHANNEL`、`STATUS`、`ATTEMPTS`、`RECEIVED`、`ERROR`。
- `--json` 输出 `{ "items": [...] }`，每项字段：

```json
{
  "attempts": 10,
  "channelId": "019bf894-2b6c-7b18-bd70-0ad6349a4af1",
  "lastError": "Unexpected token ...",
  "nextAttemptAt": null,
  "receivedAt": "2027-01-01T09:00:00.000Z",
  "status": "blocked",
  "updateId": "123456789"
}
```

状态含义：

| 状态 | 含义 |
| --- | --- |
| `pending` | 等待处理（可能处于指数退避重试等待中，`nextAttemptAt` 为下次重试时间） |
| `blocked` | 连续失败 10 次已阻塞；同频道后续更新会排队等待，直到 retry 或 skip |
| `skipped` | 已人工跳过，不再处理，同频道解除阻塞 |

### `kodama updates retry <update-id>`

```bash
kodama updates retry 123456789
```

把更新重置为 `pending`，`attempts` 清零、清空错误与退避时间，worker 会重新处理（同时解除该频道阻塞）。更新不存在退出码 1。

### `kodama updates skip <update-id>`

```bash
kodama updates skip 123456789
```

把更新标记为 `skipped`，不再处理，并解除同频道阻塞（后续 pending 更新可以继续入库）。更新不存在退出码 1。

---

## `kodama doctor`

只读诊断，不修改任何数据、不调用 `getUpdates`。输出每项检查 `[ok  ]` 或 `[FAIL]`；存在严重项失败时退出码 1。

```bash
kodama doctor
```

检查项：

| 检查 | 说明 | 严重 |
| --- | --- | --- |
| `public origin` | `PUBLIC_ORIGIN` 已配置且是合法 canonical origin | 是 |
| `media config` | S3 配置完整（全空=禁用，部分填写=失败） | 是 |
| `telegram config` | `TELEGRAM_BOT_TOKEN` 已配置 | 是 |
| `database` | SQLite 可打开，schema 版本等于当前版本 | 是 |
| `telegram bot` | `getMe` 成功（打印 `@username (id ...)`） | 是 |
| `bot binding` | 数据库绑定 Bot 与 token 对应的 Bot 一致（未绑定时提示将绑定） | 是 |
| `channel`（每个启用频道一条） | `getChat` 成功且 Bot 是频道管理员/创建者 | 是 |
| `discussion group`（每个有 `linked_chat_id` 的启用频道一条） | Bot 是关联讨论组的管理员/创建者；不是时提示把 Bot 加进讨论组（评论采集需要） | 否（仅提醒，不影响退出码） |
| `media storage` | S3 已配置时 `HeadBucket` 成功；未配置时提示已禁用 | 是（配置了才检查） |

示例输出：

```text
[ok  ] public origin: https://api.example.com
[ok  ] database: /data/koharu.sqlite (schema v2, expected v2)
[ok  ] telegram bot: @my_bot (id 123456789)
[ok  ] bot binding: bound to bot 123456789
[ok  ] channel: 某频道 (-1001234567890): bot is administrator
[ok  ] discussion group: 某频道 discussion group (-1003965744503): bot is administrator
[ok  ] media storage: S3 bucket is reachable
```

---

## 常见操作流程

```bash
# 首次部署后：迁移 + 添加频道 + 诊断
kodama migrate
kodama channel add --telegram-id -1001234567890
kodama doctor

# 暂时停用一个频道（不删历史）
kodama channel disable --telegram-id -1001234567890

# 隐藏一条不合适的消息
kodama message hide <message-uuid> --reason "spam"

# 某条更新连续失败被阻塞
kodama updates list --status blocked
kodama updates retry <update-id>     # 或者：kodama updates skip <update-id>

# 媒体下载失败后重试
kodama media status
kodama media retry --all

# 给历史消息补录表情回应（或在停机/重启后重新同步一次）
kodama reactions backfill

# 频道开了讨论组 / 换了 username 后同步元数据（含 linked_chat_id）
kodama channel refresh

# Bot 被拉进讨论组后再诊断一次（discussion group 一项应变成 ok）
kodama doctor
```

## 退出码

| 退出码 | 含义 |
| --- | --- |
| `0` | 成功（包括「已经是目标状态」的幂等操作，如重复 hide、migrate 已最新） |
| `1` | 失败：参数错误、资源不存在、配置校验失败、Telegram/S3 调用失败、doctor 有严重项失败 |
