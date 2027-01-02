# 公开 API 契约

所有接口都是只读的 `GET` / `HEAD`，**不需要认证**。读取方（博客、说说、微博客等）直接按以下契约调用即可。

- Base URL：`PUBLIC_ORIGIN`（例如 `https://api.example.com`）
- 响应编码：`application/json; charset=utf-8`（RSS 与媒体除外）
- 时间格式：UTC ISO 8601，如 `2027-01-01T09:00:00.000Z`
- 公开响应永远不会包含 Telegram 数字 ID、Bot token、`file_id`、`file_path`、S3 key 或 raw update

## 通用约定

### 错误格式

```json
{ "error": { "code": "message_not_found", "message": "Message was not found" } }
```

### 限流

每个客户端（按 IP；`TRUST_PROXY=true` 时取 `X-Forwarded-For` 第一跳）在每个固定窗口内最多 `PUBLIC_RATE_LIMIT_MAX`（默认 120）次请求，窗口长度 `PUBLIC_RATE_LIMIT_WINDOW_SECONDS`（默认 60 秒）。单进程内存计数，重启清空。

所有 `/api/v1/*` 响应都带：

```text
RateLimit-Limit: 120
RateLimit-Remaining: 119
RateLimit-Reset: <unix 秒>
```

超限时返回 `429`，带 `Retry-After: <秒>` 和 `{ "error": { "code": "rate_limited", ... } }`。

### CORS

跨域读取默认关闭。`PUBLIC_CORS_ORIGINS` 配置精确 origin（逗号分隔，不支持 `*`）后：

- 请求 `Origin` 命中白名单时返回 `Access-Control-Allow-Origin: <origin>` 与 `Vary: Origin`；
- `OPTIONS` 预检返回 `204`，允许方法 `GET, HEAD`，允许请求头 `Content-Type, Range, If-Range, If-None-Match`，暴露响应头 `Content-Length, Content-Range, ETag, Last-Modified, Accept-Ranges`。

### 游标（cursor）

列表 / 搜索 / 最新接口返回的 `nextCursor` 是 base64url 不透明字符串，绑定当前查询参数。原样带回即可取下一页；`null` 表示没有更多。不要解析或修改它，否则返回 `400 invalid_cursor`。

### 数据对象

**PublicChannel**

```json
{ "id": "<uuid>", "title": "频道标题", "username": "channel_username" }
```

`username` 可能为 `null`；`id` 是本服务生成的稳定 suite UUID（`kodama channel add` 时生成）。

**PublicMedia**

```json
{
  "id": "<uuid>",
  "kind": "photo",
  "cacheStatus": "ready",
  "mimeType": "image/jpeg",
  "width": 1280,
  "height": 720,
  "duration": null,
  "fileName": null,
  "fileSize": "4096",
  "originalUrl": "/api/v1/media/<uuid>",
  "thumbnailUrl": null
}
```

| 字段 | 说明 |
| --- | --- |
| `kind` | `photo` / `video` / `animation` / `audio` / `document` / `voice` |
| `cacheStatus` | `ready`（已缓存可访问）、`pending`（排队下载中）、`unavailable`（未缓存/超限/失败/媒体未启用） |
| `fileSize` | 字节数，字符串形式的十进制整数，可能为 `null` |
| `originalUrl` | 仅 `ready` 时为字符串：媒体被禁用或未就绪时为 `null`。代理模式下是相对路径 `/api/v1/media/<id>`（相对 API origin 补全）；配置了 `MEDIA_PUBLIC_BASE_URL` 时是 S3/CDN 绝对地址 |
| `thumbnailUrl` | 本版本恒为 `null`（保留字段） |

本服务只缓存 `photo`（≤10MB）、`animation`、`video`（各 ≤20MB）；`audio`、`document`、`voice` 永远为 `unavailable`。

**PublicReaction**（表情回应，schema v2 新增）

```json
{
  "type": "emoji",
  "emoji": "💩",
  "customEmojiId": null,
  "customEmojiUrl": null,
  "count": 1
}
```

| 字段 | 说明 |
| --- | --- |
| `type` | `emoji`（普通表情）/ `custom_emoji`（Telegram 自定义表情）/ `paid`（付费 ⭐ 反应） |
| `emoji` | `type=emoji` 时的 Unicode 字符（如 `"💩"`），其它类型为 `null` |
| `customEmojiId` | `type=custom_emoji` 时的数字 ID，其它为 `null` |
| `customEmojiUrl` | `type=custom_emoji` 时为相对路径 `/api/v1/emoji/<customEmojiId>`（经本 API 代理 t.me 的自定义表情图），其它为 `null`。前端拼上 API origin 使用 |
| `count` | 该反应的计数（≥1） |

**PublicComment**（评论，schema v2 新增）

```json
{
  "id": "<uuid>",
  "author": { "name": "克喵", "username": "kemiao", "userId": "123456789" },
  "text": "好耶",
  "html": "好耶",
  "publishedAt": "2027-01-02T01:30:00.000Z",
  "editedAt": null,
  "replyTo": { "id": "<parent-comment-uuid>", "authorName": "克喵" }
}
```

| 字段 | 说明 |
| --- | --- |
| `author.name` | 显示名（`first_name last_name`；匿名管理员用 `sender_chat.title`） |
| `author.username` / `author.userId` | 可能为 `null`（匿名管理员） |
| `text` / `html` | 评论文本与安全 HTML（与 `content.html` 同一套渲染规则；纯媒体无文字评论 `html` 为 `null`） |
| `editedAt` | 被编辑过的时间，否则 `null` |
| `replyTo` | 回复了另一条评论时的 `{ id, authorName }`，否则 `null` |

**PublicMessage**

```json
{
  "id": "<uuid>",
  "channel": { "id": "<uuid>", "title": "...", "username": "..." },
  "content": {
    "kind": "text",
    "text": "原始文本（含 caption，可能为 null）",
    "html": "安全 HTML（已转义，可能为 null）",
    "entities": [{ "type": "bold", "offset": 0, "length": 6 }]
  },
  "media": [PublicMedia],
  "mediaGroupId": null,
  "authorSignature": null,
  "publishedAt": "2027-01-01T09:00:00.000Z",
  "reactions": [PublicReaction],
  "commentCount": 0,
  "revision": 1,
  "sourceUrl": "https://t.me/username/42"
}
```

- `content.kind`：`text`（正文）/ `caption`（媒体说明）/ `none`（纯媒体无文字）。
- `content.html` 是按 Telegram entities 渲染、全部转义的安全 HTML（`<strong>`、`<em>`、`<a rel="nofollow noopener noreferrer">`、`<code>`、`<pre>`、`<blockquote>`、`<span class="tg-spoiler">` 等），可直接用 `set:html` / `v-html` 输出。
- `reactions`：该消息当前的表情回应列表，无反应为 `[]`，顺序与 Telegram 返回一致（全量替换语义）。
- `commentCount`：讨论组里归属该消息的评论数，无评论为 `0`（评论列表见 `/api/v1/messages/:id/comments`）。
- `revision`：当前 revision 号；消息被编辑后递增，只返回当前 revision。
- `sourceUrl`：Telegram 原消息链接（`https://t.me/<username>/<messageId>`），频道无 username 时为 `null`。
- 被 `kodama message hide` 隐藏的消息不会出现在任何公开接口中（其评论接口也返回 404）。

---

## 接口

### `GET /healthz`、`GET /readyz`、`GET /api/v1/health`

- `/healthz`：进程存活即 `200 {"service":"koharu-suite","status":"ok","version":"1.0.0"}`。
- `/readyz`：额外检查 SQLite 可读；失败返回 `503 {"error":{"code":"not_ready",...}}`。用于容器健康检查。
- `/api/v1/health`：同 `/healthz`，受公开限流/CORS 影响。

### `GET /api/v1/channels`

返回全部已添加频道：

```json
{ "items": [{ "id": "<uuid>", "title": "频道标题", "username": "channel_username" }] }
```

### `GET /api/v1/messages`

按频道分页读取公开消息，按 `publishedAt DESC, id DESC` 排序。

| 查询参数 | 说明 |
| --- | --- |
| `channel` | 必填，suite channel UUID |
| `limit` | 1–100，默认 50 |
| `cursor` | 上一页返回的 `nextCursor` |

响应：`{ "items": PublicMessage[], "nextCursor": "<opaque>|null" }`

错误：`400 invalid_channel` / `invalid_limit` / `invalid_cursor`，`404 channel_not_found`。

### `GET /api/v1/messages/latest`

跨频道的最新消息流，按 `publishedAt DESC, id DESC` 排序。

| 查询参数 | 说明 |
| --- | --- |
| `channel` | 可选，可重复最多 32 个（自动去重）；只返回这些频道的消息。省略=全部频道。分页时每页都必须带同样的 `channel` 参数 |
| `limit` | 1–100，默认 50 |
| `cursor` | 上一页的 `nextCursor` |

响应同上。第一页会固定一个快照时间（`snapshotAt`），翻页期间新入库或更新的消息不会插入当前分页。

错误：`400 invalid_channel` / `too_many_channels` / `invalid_limit` / `invalid_cursor`。

### `GET /api/v1/messages/:id`

单条消息详情（`PublicMessage`）。不存在或已隐藏：`404 message_not_found`；非法 UUID：`400 invalid_message_id`。

### `GET /api/v1/messages/:id/context`

返回该消息及同频道相邻消息的轻量引用，按时间顺序（新→旧）：

```json
{
  "message": PublicMessage,
  "newer": { "channelId": "<uuid>", "id": "<uuid>", "preview": "文本预览（≤40字）", "publishedAt": "..." },
  "older": { "channelId": "<uuid>", "id": "<uuid>", "preview": "...", "publishedAt": "..." }
}
```

没有更新/更旧的消息时对应字段为 `null`；隐藏的消息不会作为邻接项出现。错误：`400 invalid_message_id`、`404 message_not_found`。

### `GET /api/v1/messages/:id/comments`（schema v2 新增）

返回归属该消息的讨论组评论，按 `publishedAt ASC, id ASC`（旧→新，像聊天）排序，keyset 分页。

| 查询参数 | 说明 |
| --- | --- |
| `limit` | 1–50，默认 20 |
| `cursor` | 上一页返回的 `nextCursor`，原样回传（绑定该消息 ID） |

响应：

```json
{
  "items": [PublicComment],
  "nextCursor": "<opaque>|null"
}
```

- 评论来自频道的「关联讨论组」（`getChat` 的 `linked_chat_id`）。Bot 必须在讨论组里（管理员）才能收到评论；Bot 不在讨论组时该接口返回空列表 `{ "items": [], "nextCursor": null }`。
- `html` 与消息 `content.html` 用同一套安全渲染规则；`text` 为空字符串时 `html` 为 `null`。
- 消息被隐藏（tombstone）或不存在：`404 message_not_found`。

错误码：

| code | HTTP | 含义 |
| --- | --- | --- |
| `invalid_message_id` | 400 | `:id` 不是 UUID |
| `invalid_limit` | 400 | `limit` 不在 1–50 |
| `invalid_cursor` | 400 | cursor 损坏、或属于另一条消息 |
| `message_not_found` | 404 | 消息不存在或已被隐藏 |

示例：

```bash
curl "https://api.example.com/api/v1/messages/<messageId>/comments?limit=20"
curl "https://api.example.com/api/v1/messages/<messageId>/comments?limit=20&cursor=<nextCursor>"
```

### `GET /api/v1/emoji/:emojiId`（schema v2 新增）

自定义表情图片代理：服务端从 `https://t.me/i/emoji/<emojiId>.webp` 取图并返回（t.me 在国内不可达，所以由服务器代理；带内存缓存与负缓存）。

- `:emojiId` 仅允许数字（1–32 位），否则 `400 invalid_emoji_id`。
- 成功：`200`，`Content-Type: image/webp`，`Cache-Control: public, max-age=86400`，`ETag`（内容 sha256），支持 `If-None-Match` → `304` 与 `HEAD`。
- 取不到：`404 emoji_not_found`（`Cache-Control: public, max-age=300`，负缓存 5 分钟）。
- `PublicReaction.customEmojiUrl` 就是这个相对路径（`/api/v1/emoji/<id>`）；前端拼 API origin 后加载，失败时退化显示占位即可。

### `GET /api/v1/search/messages`

在当前 revision 中做字面量子串搜索（`%`、`_`、`\` 按字面字符处理），只返回未隐藏的消息。

| 查询参数 | 说明 |
| --- | --- |
| `q` | 必填，trim 后 1–200 个 Unicode 字符 |
| `channel` | 可重复，最多 32 个不同 UUID；对 3 字以上查询可选，省略=全部频道 |
| `from` / `to` | 可选，canonical UTC ISO 8601；`from` 含、`to` 不含；`from < to` |
| `sort` | `relevance`（默认，仅 3 字以上）或 `newest` |
| `limit` | 默认 20；3 字以上 1–50，1–2 字 1–20 |
| `cursor` | 上一页的 `nextCursor`（原样重复全部参数并带上 cursor） |

3 个字符及以上的查询（`mode: "trigram"`）：使用 SQLite FTS5 trigram 索引，`sort=relevance` 时按 `bm25` 归一化分数（0–1，越大越相关）排序，`sort=newest` 时按时间倒序且 `score` 为 `null`。

1–2 个字符的查询（`mode: "short_substring"`）：必须同时满足 **恰好一个 `channel`**、**同时给出 `from` 和 `to` 且跨度 ≤31 天**、**`sort=newest`**、**`limit` 1–20**，否则返回 `400 short_query_requires_bounded_scope`；`score` 恒为 `null`。

响应：

```json
{
  "items": [
    {
      "message": PublicMessage,
      "match": { "score": 0.7135, "snippet": "…包含关键词的纯文本片段（≤280 字符）…" }
    }
  ],
  "mode": "trigram",
  "nextCursor": "<opaque>|null"
}
```

错误码：

| code | 含义 |
| --- | --- |
| `invalid_query` | `q` 缺失、为空或超过 200 字符 |
| `invalid_channel` | `channel` 不是 UUID |
| `too_many_channels` | 去重后超过 32 个频道 |
| `channel_not_found` | 指定的单个频道不存在（404） |
| `invalid_time_range` | 时间格式非法或 `from >= to` |
| `invalid_sort` / `invalid_limit` | 排序或 limit 超出范围 |
| `short_query_requires_bounded_scope` | 短查询缺少受限的单频道/时间窗/newest |
| `invalid_cursor` | cursor 损坏或与当前参数不匹配 |

### RSS 2.0

```text
GET|HEAD /api/v1/rss.xml                     # 全局最新
GET|HEAD /api/v1/channels/:id/rss.xml        # 单频道
```

- 固定返回最多 50 条未隐藏的当前 revision，按 `publishedAt DESC, id DESC` 排序，不分页。
- 响应头：`Content-Type: application/rss+xml; charset=utf-8`、`Cache-Control: public, no-cache`、强 `ETag`、`Last-Modified`。
- 支持 `If-None-Match` 条件请求（未变化返回 `304`）与 `HEAD`。
- 条目 `<link>` 优先使用 `sourceUrl`（`https://t.me/<username>/<id>`），否则回退到 `PUBLIC_ORIGIN/api/v1/messages/<id>`；`<guid>` 为 `urn:uuid:<messageId>`；`<description>` 为安全 HTML 经 XML 转义后的文本。
- feed 的自链接与回退链接使用 `PUBLIC_ORIGIN` 构造，不读取请求 `Host`。
- 错误：`400 invalid_channel`（UUID 格式错误）、`404 channel_not_found`。

### 媒体

只在配置了 S3 媒体存储时注册该路由。

```text
GET|HEAD /api/v1/media/:id
```

- `:id` 是 `PublicMedia.id`（suite media UUID）。
- 响应头：`Content-Type`（如 `image/jpeg`）、`ETag: "<sha256>"`、`Cache-Control: public, no-cache`、`X-Content-Type-Options: nosniff`、`Accept-Ranges: bytes`、`Content-Length`。
- 支持 `If-None-Match` → `304`；支持单段 `Range: bytes=start-end` → `206` + `Content-Range`（可带 `If-Range`）；不支持/越界 Range → `416` + `Content-Range: bytes */<size>`。
- 每次请求都会重新校验：只有当前 revision、未隐藏消息、`ready` 状态的媒体才可读取，否则 `404 media_not_found`（`Cache-Control: private, no-store`）。
- 非法 UUID：`400 invalid_media_id`。
- 媒体文件从 S3 读取并流式返回；若配置了 `MEDIA_PUBLIC_BASE_URL`，公开消息中的 `originalUrl` 直接是 S3/CDN 地址，不再经过本路由。

## 消费示例

```bash
ORIGIN=https://api.example.com

curl "$ORIGIN/api/v1/channels"
curl "$ORIGIN/api/v1/messages/latest?limit=20"
curl "$ORIGIN/api/v1/messages?channel=<suiteChannelId>&limit=50"
curl "$ORIGIN/api/v1/messages/<suiteMessageId>"
curl "$ORIGIN/api/v1/messages/<suiteMessageId>/context"
curl "$ORIGIN/api/v1/messages/<suiteMessageId>/comments?limit=20"
curl "$ORIGIN/api/v1/emoji/<customEmojiId>"
curl --get "$ORIGIN/api/v1/search/messages" --data-urlencode "q=Astro"
curl --get "$ORIGIN/api/v1/search/messages" --data-urlencode "q=Astro" --data-urlencode "sort=newest"
curl "$ORIGIN/api/v1/rss.xml"
curl --head "$ORIGIN/api/v1/rss.xml"
```
