# TG 说说 API — 微博客网站对接说明（可直接交给 AI 使用）

> 本文档是**为设计/实现一个「说说」风格的微博客网站**而写的完整接口说明。
> 把整篇文档粘给 AI，即可让它按真实接口契约生成前端/后端代码、信息架构和页面设计。
> 最后附有一段可直接复制的「给 AI 的任务提示词」。

---

## 1. 这是什么

一套独立的 **Telegram 频道 → 公开 JSON API** 服务。频道里发出的每一条消息（文字、图片、视频、动图）都会被采集入库，并通过只读 HTTP API 提供给任何站点作为「说说 / 动态 / 碎碎念」数据源。

- 数据源：一个或多个 Telegram 公开频道（当前配置 1 个）
- 本站点定位：**纯消费方（read-only）**，只读 API，不写数据
- 内容形态：短文本 + 图片/视频，被编辑过的消息会更新为最新版本（revision 递增）
- 内容可被运营者「隐藏」，隐藏后接口直接不返回（404 / 从列表消失）

### 基础信息

| 项目 | 值 |
| --- | --- |
| Base URL | `https://tg-api.518339.xyz` |
| 协议 | HTTPS（HTTP 会 301 跳转） |
| 鉴权 | **无**，所有接口公开只读 |
| 数据格式 | JSON（`application/json; charset=utf-8`），RSS 为 `application/rss+xml` |
| 时间格式 | UTC ISO 8601，如 `2027-01-01T12:13:02.000Z`（毫秒精度、以 `Z` 结尾） |
| ID 格式 | UUID（小写、带连字符），如 `f8930489-875f-41ef-b63b-f5076797a2ba` |
| 限流 | 每 IP 每分钟 120 次（响应头 `RateLimit-Limit` / `RateLimit-Remaining` / `RateLimit-Reset`），超限返回 429 + `Retry-After` |
| CORS | **默认关闭**（见 §8 注意事项，浏览器直连需要运营者加白名单） |

### 当前生产环境实测值

```
频道列表：
  id       = 53021da8-2084-45cc-bd72-aefda2d1e1b7
  title    = 塔罗会
  username = kemiaoshuoshuo
```

---

## 2. 数据模型

### 2.1 PublicChannel（频道）

```json
{
  "id": "53021da8-2084-45cc-bd72-aefda2d1e1b7",
  "title": "塔罗会",
  "username": "kemiaoshuoshuo"
}
```

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | string (uuid) | 站内频道 ID，所有列表接口的 `channel` 参数都用它 |
| `title` | string | 频道标题（可作分类名展示） |
| `username` | string \| null | Telegram 频道用户名；为 null 时无法拼出 t.me 链接 |

### 2.2 PublicMessage（一条说说）★ 核心对象

```json
{
  "authorSignature": null,
  "channel": {
    "id": "53021da8-2084-45cc-bd72-aefda2d1e1b7",
    "title": "塔罗会",
    "username": "kemiaoshuoshuo"
  },
  "content": {
    "entities": [{ "type": "hashtag", "offset": 0, "length": 3 }],
    "html": "#日常 疲乏",
    "kind": "caption",
    "text": "#日常 疲乏"
  },
  "id": "f8930489-875f-41ef-b63b-f5076797a2ba",
  "media": [
    {
      "cacheStatus": "ready",
      "duration": null,
      "fileName": null,
      "fileSize": "175124",
      "height": 720,
      "id": "6a7cdd4e-0f70-47c2-8efc-5614809577cc",
      "kind": "photo",
      "mimeType": "image/jpeg",
      "originalUrl": "https://tg-api.s3.bitiful.net/koharu/media/d685069318b877ebadcc2c3c54e0f74af1caabad1e4cce0ca1c535338caf0d8e",
      "thumbnailUrl": null,
      "width": 1280
    }
  ],
  "mediaGroupId": null,
  "publishedAt": "2027-01-01T12:13:02.000Z",
  "reactions": [
    { "type": "emoji", "emoji": "❤", "customEmojiId": null, "customEmojiUrl": null, "count": 1 }
  ],
  "commentCount": 0,
  "revision": 1,
  "sourceUrl": "https://t.me/kemiaoshuoshuo/34"
}
```

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | string (uuid) | 站内消息 ID，详情/前后文接口用它。**稳定不变**（编辑后也不变） |
| `publishedAt` | string (ISO UTC) | 发布时间。列表排序、分页、展示都以它为准 |
| `revision` | number | 当前版本号。`1` 为原始版本；被编辑过则 >1。列表/详情永远只返回**最新版本** |
| `reactions` | PublicReaction[] | 表情回应列表（见 §2.6）；无回应为 `[]` |
| `commentCount` | number | 讨论组里归属这条说说的评论数（见 §2.7 / §3.7）；无评论为 `0` |
| `channel` | PublicChannel | 所属频道 |
| `authorSignature` | string \| null | 频道内的作者署名（Telegram 的 author_signature），通常为 null |
| `sourceUrl` | string \| null | Telegram 原消息链接（`https://t.me/<username>/<messageId>`），适合做「查看原文」外链；频道无 username 时为 null |
| `mediaGroupId` | string \| null | 相册（多图/多视频同一条）ID。同一 album 内的多条消息共享该值，可用于合并展示 |
| `content.kind` | `"text"` \| `"caption"` \| `"none"` | 纯文字 / 媒体配文 / 纯媒体无文字 |
| `content.text` | string \| null | 原始纯文本（含 emoji、#话题、@提及），用于摘要、SEO、纯文本渲染 |
| `content.html` | string \| null | **已转义的安全 HTML**，可直接作为富文本插入页面（见 §2.4） |
| `content.entities` | array | Telegram 富文本实体（见 §2.3），用于自行处理话题标签、链接等 |
| `media` | PublicMedia[] | 媒体数组，**可能为空数组**（纯文字说说） |

### 2.3 content.entities（富文本实体）

每个实体描述 `content.text` 里的一段区间：

```json
{ "type": "hashtag", "offset": 0, "length": 3 }
```

| 字段 | 说明 |
| --- | --- |
| `type` | 实体类型，常见：`bold` `italic` `underline` `strikethrough` `spoiler` `code` `pre` `text_link` `url` `email` `phone_number` `hashtag` `cashtag` `mention` `blockquote` `custom_emoji` `expandable_blockquote` |
| `offset` | 起始位置，**以 UTF-16 code unit 计**（与 JavaScript 字符串下标一致；Go/Python/Rust 等按码点索引的语言需要自行换算） |
| `length` | 长度，同为 UTF-16 code unit |
| `url` | 仅 `text_link` 有：目标链接 |
| `language` | 仅 `pre` 有：代码语言 |
| `customEmojiId` | 仅 `custom_emoji` 有 |
| `unixTime` | 仅 `date_time` 有 |

**重点：`hashtag` 不会出现在 `content.html` 里**（服务端不把它渲染成 `<a>`），所以话题标签需要前端自己用 `entities` 做提取和链接化。示例：

```js
// 从 text + entities 提取话题标签
function collectHashtags(text, entities) {
  return (entities ?? [])
    .filter((e) => e.type === 'hashtag')
    .map((e) => text.slice(e.offset, e.offset + e.length)); // '#日常'
}
```

### 2.4 content.html（安全 HTML）

服务端已把 Telegram 实体渲染成 HTML，并且**全部做过转义**，可以安全地直接插入（Vue `v-html` / React `dangerouslySetInnerHTML` / Astro `set:html`）。

支持的标签：

| 实体 | 输出 |
| --- | --- |
| bold / italic / underline / strikethrough | `<strong>` `<em>` `<u>` `<s>` |
| spoiler | `<span class="tg-spoiler">`（需要自己写 CSS 做「点击揭示」） |
| code / pre | `<code>` / `<pre><code class="language-xxx">` |
| blockquote | `<blockquote>` / `<blockquote class="tg-expandable-blockquote">` |
| text_link / url / email / phone_number | `<a href="..." rel="nofollow noopener noreferrer">` |

- 只允许 `http:` `https:` `mailto:` `tg:` 协议，其它链接会被降级为纯文本
- 不包含 `<script>`、事件属性等危险内容
- 换行以纯文本形式保留（`\n`），需要 CSS `white-space: pre-wrap` 或自己替换成 `<br>`

### 2.5 PublicMedia（媒体）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | string (uuid) | 媒体 ID |
| `kind` | `photo` \| `video` \| `animation` \| `audio` \| `document` \| `voice` | 媒体类型 |
| `mimeType` | string \| null | 如 `image/jpeg`、`video/mp4` |
| `width` / `height` | number \| null | 像素尺寸（图片/视频可用，用来占位防抖） |
| `duration` | number \| null | 秒（视频/动图/音频） |
| `fileName` | string \| null | 文件名（视频/文档） |
| `fileSize` | string \| null | 字节数，**字符串形式的十进制整数**（超大数不丢精度） |
| `cacheStatus` | `"ready"` \| `"pending"` \| `"unavailable"` | 是否已有可访问的副本 |
| `originalUrl` | string \| null | 可直接访问的媒体地址；**只有 `cacheStatus === "ready"` 才有值** |
| `thumbnailUrl` | string \| null | 缩略图；**当前版本恒为 null**（用 `originalUrl` + `width/height` 自己缩放） |

关于 `cacheStatus`：

- `ready`：媒体已镜像到对象存储，`originalUrl` 是**国内可直连的 CDN/对象存储地址**（不是 Telegram 链接），可直接 `<img src>` / `<video src>`
- `pending`：正在后台下载，稍后刷新即变 `ready`
- `unavailable`：无法镜像（超过 20MB 的 Telegram Bot 限制、下载失败、或非缓存类型）

**只有 `photo`、`animation`、`video` 会被镜像**：`photo` ≤10MB，`animation`/`video` ≤20MB（Telegram Bot API 硬限制）。`audio` / `document` / `voice` 永远不会被镜像，`originalUrl` 恒为 null。

因此渲染规则建议：

```
media[].originalUrl 有值  → 正常展示图片/视频
media[].originalUrl 为 null 且 sourceUrl 有值 → 显示占位图 + 「在 Telegram 查看」
```

### 2.6 PublicReaction（表情回应）

```json
{ "type": "emoji", "emoji": "💩", "customEmojiId": null, "customEmojiUrl": null, "count": 1 }
```

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `type` | `"emoji"` / `"custom_emoji"` / `"paid"` | 普通表情 / Telegram 自定义表情 / 付费 ⭐ 反应 |
| `emoji` | string 或 null | `type=emoji` 时的 Unicode 字符（如 `"💩"`、`"❤"`），其它类型为 `null` |
| `customEmojiId` | string 或 null | `type=custom_emoji` 时的数字 ID，其它为 `null` |
| `customEmojiUrl` | string 或 null | `type=custom_emoji` 时的**相对路径** `/api/v1/emoji/<id>`（本 API 代理的图片，见 §3.8），其它为 `null`；用 API Base URL 拼全 |
| `count` | number | 计数（≥1） |

- 每次 Telegram 推送的是**全量计数**（替换语义），旧的反应会直接消失，不用做增量。
- `type=paid` 只有计数，没有可显示的 emoji 图片（可显示 ⭐ 或直接显示数字）。
- 没有反应时 `reactions` 是 `[]`。

### 2.7 PublicComment（评论）

```json
{
  "id": "b1e2c3d4-1111-4222-8333-444444444444",
  "author": { "name": "克喵", "username": "kemiao", "userId": "123456789" },
  "text": "好耶",
  "html": "好耶",
  "publishedAt": "2027-01-02T01:30:00.000Z",
  "editedAt": null,
  "replyTo": null
}
```

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | string (uuid) | 评论 ID |
| `author.name` | string | 显示名（`first_name last_name`；匿名管理员用频道/群名） |
| `author.username` | string 或 null | Telegram 用户名，可能为 `null` |
| `author.userId` | string 或 null | 数字用户 ID（字符串），匿名管理员为 `null` |
| `text` | string | 纯文本，可能是空字符串（纯贴纸/图片评论） |
| `html` | string 或 null | 安全 HTML（与 `content.html` 同一套渲染）；`text` 为空时为 `null` |
| `publishedAt` | string (ISO UTC) | 评论时间 |
| `editedAt` | string 或 null | 被编辑过的时间，否则 `null` |
| `replyTo` | `{ id, authorName }` 或 null | 回复了另一条评论时给出被回复评论的 id 与作者名，否则 `null` |

- 评论来自频道的**关联讨论组**（Telegram 频道的评论区），按 `publishedAt ASC, id ASC`（旧→新，像聊天记录）返回。
- 评论只在 Bot 被加入讨论组之后才会被采集；历史评论与 Bot 不在讨论组时的评论都没有。没有评论时接口返回空列表，不报错。

---

## 3. 接口清单

所有接口都是 `GET`（RSS 支持 `HEAD`）。路径前缀 `/api/v1`。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/api/v1/health` | 健康检查 |
| GET | `/api/v1/channels` | 频道列表 |
| GET | `/api/v1/messages/latest` | 🔥 **全站最新动态流**（首页用） |
| GET | `/api/v1/messages?channel=<id>` | 单频道分页列表 |
| GET | `/api/v1/messages/<id>` | 单条详情 |
| GET | `/api/v1/messages/<id>/context` | 前后条导航（详情页用） |
| GET | `/api/v1/messages/<id>/comments` | 评论列表（详情页评论区用，§3.7） |
| GET | `/api/v1/emoji/<emojiId>` | 自定义表情图片代理（§3.8） |
| GET | `/api/v1/search/messages?q=<词>` | 全文搜索 |
| GET | `/api/v1/rss.xml` | 全站 RSS 2.0 |
| GET | `/api/v1/channels/<id>/rss.xml` | 单频道 RSS 2.0 |
| GET | `/api/v1/media/<mediaId>` | 媒体代理（一般不需要，用 `originalUrl` 即可） |

### 3.1 `GET /api/v1/health`

```json
{ "service": "koharu-suite", "status": "ok", "version": "1.0.0" }
```

### 3.2 `GET /api/v1/channels`

```json
{
  "items": [{ "id": "53021da8-2084-45cc-bd72-aefda2d1e1b7", "title": "塔罗会", "username": "kemiaoshuoshuo" }]
}
```

用途：做「分类/来源筛选」下拉、页脚频道链接、确定 `channel` 参数。

### 3.3 `GET /api/v1/messages/latest` 🔥 首页主接口

参数：

| 参数 | 必需 | 说明 |
| --- | --- | --- |
| `channel` | 否 | suite channel UUID。**可重复传多个**（最多 32 个不同 ID，自动去重）。省略 = 全部频道 |
| `limit` | 否 | 1–100，默认 50 |
| `cursor` | 否 | 上一页返回的 `nextCursor`，原样带回 |

响应：

```json
{ "items": [PublicMessage, ...], "nextCursor": "<opaque 字符串>|null" }
```

排序：`publishedAt DESC, id DESC`（最新在前）。

- 第一页会锁定一个快照时间点，翻页过程中新入库的消息不会插队，**分页稳定**
- `nextCursor` 为 `null` 表示没有更多

### 3.4 `GET /api/v1/messages?channel=<id>`

单频道分页，参数同上（`channel` **必填**，`limit` 1–100 默认 50，`cursor` 可选）。响应同 §3.3。

错误：`400 invalid_channel`（不是 UUID）/ `400 invalid_limit` / `400 invalid_cursor` / `404 channel_not_found`。

### 3.5 `GET /api/v1/messages/<id>`

返回单条 `PublicMessage`。不存在或已被隐藏 → `404 message_not_found`。非 UUID → `400 invalid_message_id`。

### 3.6 `GET /api/v1/messages/<id>/context`

详情页的「上一条 / 下一条」导航：

```json
{
  "message": { "...": "完整 PublicMessage" },
  "newer": { "channelId": "53021da8-...", "id": "f8930489-...", "preview": "#日常 疲乏", "publishedAt": "2027-01-01T12:13:02.000Z" },
  "older": { "channelId": "53021da8-...", "id": "7b67926d-...", "preview": "#日常 再见👋2026，你好！2027", "publishedAt": "2026-12-31T16:05:35.000Z" }
}
```

- `newer` / `older` 是**同频道**内的相邻消息，只有轻量字段（`preview` 是压缩空白后最多 40 字的纯文本摘要，没有媒体）
- 没有相邻消息时为 `null`
- 隐藏的消息不会作为相邻项出现

### 3.7 `GET /api/v1/messages/<id>/comments`

返回这条说说的评论（来自频道关联讨论组），按 `publishedAt ASC, id ASC`（旧→新）排序。

| 参数 | 必需 | 说明 |
| --- | --- | --- |
| `limit` | 否 | 1–50，默认 20 |
| `cursor` | 否 | 上一页的 `nextCursor`，原样回传（绑定这条消息） |

响应：

```json
{
  "items": [PublicComment],
  "nextCursor": "<opaque>|null"
}
```

- 消息不存在或已被隐藏 → `404 message_not_found`；非法消息 ID → `400 invalid_message_id`；`limit` 越界 → `400 invalid_limit`；cursor 损坏或属于别的消息 → `400 invalid_cursor`。
- 没有评论（或频道没开讨论组 / Bot 不在讨论组）→ `{ "items": [], "nextCursor": null }`，不是错误。

```bash
curl "$BASE/api/v1/messages/<messageId>/comments?limit=20"
curl "$BASE/api/v1/messages/<messageId>/comments?limit=20&cursor=<nextCursor>"
```

### 3.8 `GET /api/v1/emoji/<emojiId>`

自定义表情图片代理：`PublicReaction.customEmojiUrl` 给出的 `/api/v1/emoji/<id>` 就指向这里（服务端从 t.me 取图并缓存）。

- 成功：`200`，`Content-Type: image/webp`，`Cache-Control: public, max-age=86400`，带 `ETag`，支持 `If-None-Match`（`304`）与 `HEAD`。
- 取不到：`404 emoji_not_found`；非数字 id：`400 invalid_emoji_id`。
- 用法：`<img :src="resolveApiUrl(reaction.customEmojiUrl)" width="16" height="16" alt="">`，失败时用占位（如显示 🔘 或省略）即可。
- **注意**：它是图片，不是 JSON，别用解析 JSON 的封装去请求它（现有同源代理/缓存层对非 JSON 应透传）。

### 3.9 `GET /api/v1/search/messages`

| 参数 | 必需 | 说明 |
| --- | --- | --- |
| `q` | ✅ | 关键词，trim 后 1–200 个字符 |
| `channel` | 视情况 | 可重复（≤32 个 UUID）。**1–2 字的短查询必须且只能传一个 `channel`** |
| `from` / `to` | 视情况 | UTC ISO 时间范围，`from` 含、`to` 不含；**1–2 字短查询必须给且跨度 ≤31 天** |
| `sort` | 否 | `relevance`（相关度，默认，仅 3 字以上可用）/ `newest`（最新，**短查询必须用这个**） |
| `limit` | 否 | 3 字以上 1–50（默认 20）；1–2 字 1–20 |
| `cursor` | 否 | 上一页的 `nextCursor`（翻页时其余参数必须原样重复） |

响应：

```json
{
  "items": [
    {
      "message": { "...": "PublicMessage" },
      "match": { "score": 0.6233319674171923, "snippet": "#日常 再见👋2026，你好！2027" }
    }
  ],
  "mode": "trigram",
  "nextCursor": null
}
```

- `mode`：`trigram`（3 字以上，走 FTS5 trigram 索引）/ `short_substring`（1–2 字，走子串匹配）
- `score`：`0–1`，越大越相关；`sort=newest` 或短查询时为 `null`
- `snippet`：≤280 字符的纯文本片段，已围绕命中词截断（含 `…`），**不含高亮标记**，需要自己高亮
- 匹配语义是**字面量子串**（`%`、`_`、`\` 都是普通字符，不是通配符）

错误码：

| code | HTTP | 含义 |
| --- | --- | --- |
| `invalid_query` | 400 | `q` 缺失/为空/超 200 字符 |
| `invalid_channel` | 400 | `channel` 不是 UUID |
| `too_many_channels` | 400 | 超过 32 个不同频道 |
| `channel_not_found` | 404 | 指定频道不存在 |
| `invalid_time_range` | 400 | 时间格式错误或 `from >= to` |
| `invalid_sort` / `invalid_limit` | 400 | 参数越界 |
| `short_query_requires_bounded_scope` | 400 | 1–2 字查询没给单频道 / 时间窗 / `sort=newest`，或窗口 >31 天 |
| `invalid_cursor` | 400 | cursor 损坏或参数不匹配 |

示例：

```bash
# 3 字以上，相关度排序
curl --get "https://tg-api.518339.xyz/api/v1/search/messages" --data-urlencode "q=塔罗"
# 1–2 字：必须单频道 + ≤31 天窗口 + newest
curl --get "https://tg-api.518339.xyz/api/v1/search/messages" \
  --data-urlencode "q=日常" \
  --data-urlencode "channel=53021da8-2084-45cc-bd72-aefda2d1e1b7" \
  --data-urlencode "from=2026-12-20T00:00:00.000Z" \
  --data-urlencode "to=2027-01-02T00:00:00.000Z" \
  --data-urlencode "sort=newest"
```

### 3.10 RSS

```
GET|HEAD /api/v1/rss.xml                    # 全站
GET|HEAD /api/v1/channels/<id>/rss.xml      # 单频道
```

- RSS 2.0，固定最多 50 条，不分页
- `<link>` 优先是 Telegram 原帖地址，无 username 时回退到本站消息地址
- `<guid>` 是 `urn:uuid:<messageId>`
- `<description>` 是安全 HTML 经 XML 转义后的内容
- 支持 `If-None-Match`（304）和 `HEAD`
- 适合直接做成站点的「订阅」入口，或用 `/api/v1/rss.xml` 投喂 RSS 阅读器做二次聚合

### 3.11 `GET /api/v1/media/<mediaId>`

媒体代理路由：服务端从对象存储读出并流式返回，支持 `Range`（视频拖动进度条）、`ETag`、`304`。

> 一般**不需要**用这个：`media[].originalUrl` 已经是国内可直连的 CDN 地址（当前部署是缤纷云直链）。只有运营者关闭直链模式时才回落到本代理，此时 `originalUrl` 会是相对路径 `/api/v1/media/<id>`，用 Base URL 拼全即可。

### 3.12 错误响应统一格式

```json
{ "error": { "code": "message_not_found", "message": "Message was not found" } }
```

---

## 4. 典型调用流程

### 首页信息流

```
1. GET /api/v1/channels           → 拿频道（做来源筛选、页脚）
2. GET /api/v1/messages/latest?limit=20
   → 渲染卡片列表
3. 用户点「加载更多」：
   GET /api/v1/messages/latest?limit=20&cursor=<上次的 nextCursor>
```

### 详情页

```
GET /api/v1/messages/<id>                    → 正文（含 reactions、commentCount）
GET /api/v1/messages/<id>/context            → 上一条 / 下一条导航
GET /api/v1/messages/<id>/comments?limit=20  → 评论区首屏；「加载更多」带 cursor
```

### 搜索页

```
关键词长度 >= 3：
  GET /api/v1/search/messages?q=xxx&limit=20[&channel=...]

关键词长度 1–2：
  GET /api/v1/search/messages?q=xx
      &channel=<单个频道>
      &from=<今天-30天>T00:00:00.000Z
      &to=<明天>T00:00:00.000Z
      &sort=newest
      &limit=20
```

### 话题标签页

`entities` 里 `type === "hashtag"` 的文本累积成一个标签集合（服务端不提供聚合接口，需要前端遍历已加载的消息自己聚合，或在构建期全量抓取后生成）。

---

## 5. 前端渲染要点

### 5.1 文本

```html
<!-- 富文本：直接插入安全 HTML -->
<div class="post-body" v-html="message.content.html"></div>
```

```css
.post-body { white-space: pre-wrap; word-break: break-word; }
.post-body .tg-spoiler { background: #333; color: transparent; border-radius: 4px; }
.post-body .tg-spoiler:active,
.post-body .tg-spoiler.revealed { background: transparent; color: inherit; }
```

纯文本场景（列表摘要、SEO description、搜索高亮）用 `content.text`。

### 5.2 图片 / 视频

```html
<!-- 图片：用 width/height 占位避免布局抖动 -->
<img
  v-if="m.kind === 'photo'"
  :src="m.originalUrl"
  :width="m.width"
  :height="m.height"
  loading="lazy"
  decoding="async"
  :alt="message.content.text || '说说图片'"
/>

<!-- 视频 / 动图 -->
<video v-else-if="m.kind === 'video' || m.kind === 'animation'"
       :src="m.originalUrl" :poster="m.thumbnailUrl || undefined"
       controls preload="metadata" playsinline></video>

<!-- 媒体不可用时的兜底 -->
<a v-else :href="message.sourceUrl">在 Telegram 查看</a>
```

- `photo` 的 `originalUrl` 是**原图**（最大边通常 1280–2560），列表里建议用 CSS 限制尺寸并配 `loading="lazy"`；`thumbnailUrl` 目前恒为 null，如果需要缩略图，可在 `originalUrl` 后按服务商规则拼参数（缤纷云支持图片处理参数），或自己走图片 CDN 处理
- 多图：`media` 数组长度 > 1 时做九宫格/相册网格；`mediaGroupId` 相同说明是同一个相册（跨多条消息）

### 5.3 话题标签链接化

```js
function linkifyHashtags(text, entities) {
  // 用 entities 里的 hashtag 区间生成 <a href="/tag/日常">
}
```

### 5.4 时间显示

`publishedAt` 是 UTC。前端转本地时区显示，推荐：相对时间（3 分钟前 / 昨天 14:20）+ `title` 里放完整时间。

### 5.5 编辑过的说说

`revision > 1` 表示这条被编辑过。可在卡片角落标注「已编辑」，具体改了什么接口不提供（只给最新版本）。

### 5.6 原文链接

`sourceUrl` 是 Telegram 原帖地址，适合做「查看原文 / 在 Telegram 打开」外链，记得 `target="_blank" rel="noopener noreferrer"`。

### 5.7 表情回应与评论区

**表情回应（卡片 + 详情都显示）**：`message.reactions` 为空数组就不渲染。每项渲染成只读的胶囊（圆角 999px 的小 chip）：

```html
<span class="reaction" v-for="r in message.reactions" :key="r.type + (r.emoji ?? r.customEmojiId ?? 'paid')">
  <img v-if="r.type === 'custom_emoji' && r.customEmojiUrl" :src="resolveApiUrl(r.customEmojiUrl)" width="16" height="16" alt="">
  <template v-else>{{ r.type === 'paid' ? '⭐' : r.emoji }}</template>
  <span class="count">{{ r.count }}</span>
</span>
```

**评论数（卡片底部）**：`message.commentCount > 0` 时显示一个评论气泡图标 + 数字，点击跳到详情页评论区（如 `/memo/<id>#comments`）。

**评论区（只在详情页）**：

- 标题「评论 N」（N 就是 `message.commentCount`）。
- 列表用 `GET /api/v1/messages/<id>/comments`，每项是 `CommentItem`：首字圆形头像（用 `author.name` 首字 + 按名字 hash 取底色）、作者名、相对时间（`publishedAt`，`editedAt` 非空时可加「已编辑」）、正文（`<div class="post-body" v-html="html">`，`html` 为 null 时显示 `text`），`replyTo` 非空时显示「回复 @作者名」。
- 「加载更多」按钮用 `nextCursor` 分页（`limit` 建议 20），没有 `nextCursor` 就隐藏按钮。
- 空态：「还没有评论」，可附「去 Telegram 评论」外链（`sourceUrl`，没有就不显示）。
- 评论接口 404（说说被隐藏）时显示错误态即可，页面本身已经由详情接口处理。

**只读**：本站不能点表情、不能发评论、不能点赞；这些都是只读展示。

---

## 6. 建议的信息架构（微博客站点）

| 页面 | 数据来源 | 说明 |
| --- | --- | --- |
| 首页 / 时间线 | `/api/v1/messages/latest` | 卡片流 + 无限滚动或「加载更多」，可带频道筛选 chips |
| 说说详情 | `/api/v1/messages/:id` + `/context` + `/comments` | 正文、媒体、表情回应、上一条/下一条、评论区、原文链接 |
| 搜索 | `/api/v1/search/messages` | 支持关键词 + 时间范围 + 频道；注意 1–2 字的限制要在 UI 上提前提示 |
| 标签页（可选） | 由 `entities.hashtag` 聚合 | 无服务端聚合接口，构建期生成或前端聚合 |
| 归档（可选） | `/api/v1/messages?channel=` 逐页拉取 | 按月分组、按年归档 |
| 订阅 | `/api/v1/rss.xml` | 页脚 RSS 图标 + `<link rel="alternate" type="application/rss+xml">` |
| 关于 | 静态 | 说明内容同步自 Telegram 频道，附频道链接 `https://t.me/<username>` |

### 缓存与性能建议

- 列表接口带 `limit` 上限 100，首页建议 10–20
- 服务端限流 120 次/分钟/IP：**静态站点优先在构建期（SSG/ISR）抓取**，或由你自己的后端做一层 60 秒缓存代理，避免每个访客都直连
- RSS 支持 `ETag` 条件请求，轮询用 `If-None-Match`
- 游标（`nextCursor`）是不透明字符串，**只能原样回传，不要解析或改**
- 图片是直连 CDN，浏览器可以正常走 HTTP 缓存

---

## 7. 完整可运行示例

### 抓最新 10 条（Node.js / fetch）

```js
const BASE = 'https://tg-api.518339.xyz';

async function fetchLatest(limit = 10, cursor) {
  const url = new URL('/api/v1/messages/latest', BASE);
  url.searchParams.set('limit', String(limit));
  if (cursor) url.searchParams.set('cursor', cursor);
  const res = await fetch(url, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json(); // { items, nextCursor }
}

const page = await fetchLatest(10);
for (const post of page.items) {
  const text = post.content.text ?? '';
  const images = post.media.filter((m) => m.kind === 'photo' && m.originalUrl);
  console.log(post.publishedAt, text.slice(0, 40), images.length ? `[${images.length} 图]` : '');
}
```

### Astro 静态站点构建期拉取

```ts
// src/lib/moments.ts
const BASE = import.meta.env.MOMENTS_API ?? 'https://tg-api.518339.xyz';

export async function getAllMoments(maxPages = 10) {
  const all = [];
  let cursor: string | null = null;
  for (let i = 0; i < maxPages; i += 1) {
    const url = new URL('/api/v1/messages/latest', BASE);
    url.searchParams.set('limit', '50');
    if (cursor) url.searchParams.set('cursor', cursor);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`moments api ${res.status}`);
    const page = await res.json();
    all.push(...page.items);
    cursor = page.nextCursor;
    if (!cursor) break;
  }
  return all;
}
```

### 纯静态 HTML + 原生 JS（零构建）

```html
<ul id="feed"></ul>
<script type="module">
  const res = await fetch('https://tg-api.518339.xyz/api/v1/messages/latest?limit=20');
  const { items } = await res.json();
  document.getElementById('feed').innerHTML = items
    .map(
      (p) => `
      <li data-id="${p.id}">
        <time datetime="${p.publishedAt}">${new Date(p.publishedAt).toLocaleString()}</time>
        <div class="body">${p.content.html ?? ''}</div>
        ${p.media
          .filter((m) => m.originalUrl)
          .map((m) =>
            m.kind === 'photo'
              ? `<img src="${m.originalUrl}" width="${m.width}" height="${m.height}" loading="lazy" alt="">`
              : `<video src="${m.originalUrl}" controls preload="metadata" playsinline></video>`,
          )
          .join('')}
        ${p.sourceUrl ? `<a href="${p.sourceUrl}" target="_blank" rel="noopener noreferrer">原文</a>` : ''}
      </li>`,
    )
    .join('');
</script>
```

> 注意：这种浏览器直连方案要求运营者把站点 origin 加进 `PUBLIC_CORS_ORIGINS`（见 §8）。否则用构建期抓取或自建代理。

---

## 8. 注意事项 / 常见坑

1. **CORS 默认关闭**
   服务端跨域读取默认拒绝。若站点在浏览器里直接 `fetch` 这个 API，需要运营者把**精确 origin**（如 `https://blog.example.com`，含协议、不带斜杠、不支持通配符）写进服务端的 `PUBLIC_CORS_ORIGINS`。
   **推荐做法**：SSG/ISR 构建期抓取，或自建一个 60s 缓存的服务端代理——既不用改服务端配置，也能扛住限流。

2. **1–2 字短查询的限制**
   中文单字/双字搜索必须同时满足：恰好一个 `channel` + `from`/`to` 且 ≤31 天 + `sort=newest` + `limit<=20`。UI 上要提前限制，否则会拿到 `400 short_query_requires_bounded_scope`。

3. **不要解析 `nextCursor`**
   它绑定查询参数与排序，是不透明的；改动或跨查询复用会 400 `invalid_cursor`。

4. **`limit` 上限**
   列表/详情 100，搜索 50（短查询 20）。超限 400 `invalid_limit`。

5. **`fileSize` 是字符串**
   `"175124"` 而不是数字，用 `Number(fileSize)` 再格式化。

6. **`thumbnailUrl` 目前恒为 null**
   不要依赖它做预览图；用 `originalUrl` + CSS 缩放，或用服务商的图片处理参数生成缩略图。

7. **媒体可能没有 URL**
   `originalUrl` 为 null 时（`pending` / `unavailable`，或 `audio`/`document`/`voice` 类型）必须有兜底 UI。

8. **隐藏内容**
   被运营者隐藏的说说会从列表/搜索/RSS 消失，详情返回 404。前端遇到 404 应展示「内容不可用」而不是白屏。

9. **时间一律 UTC**
   `publishedAt` / `from` / `to` 都是 UTC ISO 8601（必须 `Z` 结尾且毫秒齐全，如 `2027-01-01T00:00:00.000Z`），本地时区转换只在前端做。

10. **分页是快照级**
    翻页途中新消息不会插队；想拿最新的就重新从第一页开始。

11. **搜索是字面量子串**
    不做分词/模糊匹配，`%`、`_`、`\` 都是普通字符，不会命中「近似词」。

12. **评论功能的边界**
    评论来自频道的讨论组，Bot 不在讨论组里（或频道没开讨论组）时就永远没有评论（`commentCount: 0`、评论接口返回空列表）。评论只存文本（没有评论图片/贴纸/头像）。评论按时间正序返回（旧→新）。
13. **`customEmojiUrl` 是相对路径**
    `custom_emoji` 反应的图片地址是 `/api/v1/emoji/<id>`（不是完整 URL），需要拼 API Base URL。它是 `image/webp` 图片，失败时可退化显示（例如显示 ⭐ 或省略这个反应）。
14. **`reactions` / `commentCount` 可能缺失**
    对接的是旧版本服务时响应里没有这两个字段，前端请用 `message.reactions ?? []`、`message.commentCount ?? 0` 兜底。
15. **评论数可能比已加载的评论多**
    `commentCount` 是总数，评论列表是分页的——标题用 `commentCount`，列表只显示已加载的部分。

---

## 9. 速查表

```bash
BASE=https://tg-api.518339.xyz
CH=53021da8-2084-45cc-bd72-aefda2d1e1b7

curl "$BASE/api/v1/health"
curl "$BASE/api/v1/channels"
curl "$BASE/api/v1/messages/latest?limit=20"
curl "$BASE/api/v1/messages/latest?channel=$CH&limit=20"
curl "$BASE/api/v1/messages?channel=$CH&limit=50"
curl "$BASE/api/v1/messages/<messageId>"
curl "$BASE/api/v1/messages/<messageId>/context"
curl "$BASE/api/v1/messages/<messageId>/comments?limit=20"
curl -o emoji.webp "$BASE/api/v1/emoji/<customEmojiId>"
curl --get "$BASE/api/v1/search/messages" --data-urlencode "q=塔罗"
curl "$BASE/api/v1/rss.xml"
curl "$BASE/api/v1/channels/$CH/rss.xml"
```

---

## 10. 给 AI 的任务提示词（直接复制）

> 下面这段可以连同本文档一起粘贴给 AI，让它产出具体的站点设计与代码。

```text
你是一名资深前端/全栈工程师。请基于上面这份「TG 说说 API」文档，帮我设计并实现一个「说说 / 碎碎念」风格的微博客静态网站。

约束与背景：
- 数据源只有一个：上面的只读 JSON API（Base URL 见文档）。不要假设有写接口、登录、评论、点赞服务端；这些若要保留只能纯前端本地实现。
- 优先采用静态生成（Astro / Next SSG / 纯 HTML）在构建期抓取数据，避免浏览器直连受 CORS 限制和限流影响。
- 视觉风格：极简、留白多、正文优先、浅色/深色双主题，中文排版舒适（行高 1.75 左右），移动端优先，单列最大宽度约 680–720px。
- 内容单元是「说说卡片」：时间（相对时间 + hover 显示完整时间）、正文（渲染 content.html，支持 spoiler 点击揭示）、媒体（1 图大图、2 图并排、3 图以上九宫格；视频用 <video>）、话题标签（从 entities 提取并链接）、表情回应胶囊（reactions 数组，emoji 直接显示字符、custom_emoji 用 customEmojiUrl 的 <img>、paid 显示 ⭐，后跟 count；空数组不显示）、评论数（commentCount > 0 时显示图标 + 数字，链接到详情页评论区）、底部「原文」外链（sourceUrl）与「已编辑」标记（revision > 1）。
- 详情页要有评论区：用 GET /api/v1/messages/<id>/comments 分页加载（limit 20，nextCursor 加载更多），每条评论显示首字头像、作者名、相对时间、正文（v-html 用 html，html 为 null 用 text）、replyTo 时显示「回复 @作者名」；空态「还没有评论」；只读、不能发评论或点表情。
- 必须处理：空媒体、originalUrl 为 null 的兜底、详情 404、加载更多（nextCursor）、搜索的 1–2 字短查询限制（自动补单频道 + 近 30 天窗口 + sort=newest）、fileSize 是字符串、时间全部走 UTC 转本地、reactions / commentCount 缺失时用 ?? [] / ?? 0 兜底、customEmojiUrl 是相对路径需要拼 Base URL。
- 需要的页面：首页时间线（无限滚动或加载更多）、说说详情（含上一条/下一条 + 评论区）、搜索页（关键词 + 时间范围 + 频道筛选）、标签页（由 hashtag 聚合）、RSS 订阅入口（<link rel="alternate">）、关于页。
- 额外：生成 sitemap.xml、每页正确的 <title>/<meta description>（用纯文本摘要）、OG 卡片（首图用 media[0].originalUrl）、以及一个可按月归档的归档页。

请先给出信息架构 + 组件拆分 + 数据获取层（含类型定义）的设计，再输出可运行的代码（含样式）。使用 TypeScript。
```

```text
// 建议的类型定义（可直接给 AI 复用）
export type MediaKind = 'photo' | 'video' | 'animation' | 'audio' | 'document' | 'voice';

export interface PublicChannel { id: string; title: string; username: string | null }

export interface PublicMedia {
  id: string;
  kind: MediaKind;
  cacheStatus: 'ready' | 'pending' | 'unavailable';
  mimeType: string | null;
  width: number | null;
  height: number | null;
  duration: number | null;
  fileName: string | null;
  fileSize: string | null;
  originalUrl: string | null;
  thumbnailUrl: string | null;
}

export interface MessageEntity {
  type: string;
  offset: number;   // UTF-16 code units
  length: number;
  url?: string;
  language?: string;
  customEmojiId?: string;
  unixTime?: number;
}

export interface PublicReaction {
  type: 'emoji' | 'custom_emoji' | 'paid';
  emoji: string | null;
  customEmojiId: string | null;
  customEmojiUrl: string | null;   // 相对路径 /api/v1/emoji/<id>
  count: number;
}

export interface PublicComment {
  id: string;
  author: { name: string; username: string | null; userId: string | null };
  text: string;
  html: string | null;
  publishedAt: string;             // UTC ISO 8601
  editedAt: string | null;
  replyTo: { id: string; authorName: string } | null;
}

export interface CommentPage { items: PublicComment[]; nextCursor: string | null }

export interface PublicMessage {
  id: string;
  publishedAt: string;            // UTC ISO 8601
  revision: number;
  authorSignature: string | null;
  channel: PublicChannel;
  mediaGroupId: string | null;
  content: {
    kind: 'text' | 'caption' | 'none';
    text: string | null;
    html: string | null;
    entities: MessageEntity[];
  };
  media: PublicMedia[];
  reactions: PublicReaction[];
  commentCount: number;
  sourceUrl: string | null;
}

export interface Page<T> { items: T[]; nextCursor: string | null }

export interface SearchKey {
  q: string;
  channel?: string[];
  from?: string;   // 2027-01-01T00:00:00.000Z
  to?: string;
  sort?: 'relevance' | 'newest';
  limit?: number;
  cursor?: string;
}

export interface SearchItem { message: PublicMessage; match: { score: number | null; snippet: string } }
export interface SearchPage { items: SearchItem[]; mode: 'trigram' | 'short_substring'; nextCursor: string | null }

export interface MessageContext {
  message: PublicMessage;
  newer: { channelId: string; id: string; preview: string | null; publishedAt: string } | null;
  older: { channelId: string; id: string; preview: string | null; publishedAt: string } | null;
}
```
