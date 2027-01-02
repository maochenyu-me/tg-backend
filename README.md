# koharu-suite

独立的 Telegram 频道动态 API 服务：用 Bot 采集一个或多个公开频道的消息，存入本地 SQLite，并以公开 JSON API / 搜索 / RSS / 媒体代理的形式提供给博客、说说、微博客等项目作为动态数据源。

- 单进程：HTTP API + Telegram 采集 worker + 媒体下载 worker 跑在同一个进程里
- 存储：SQLite（WAL）+ 可选 S3 兼容对象存储（媒体）
- 部署：单个 Docker 镜像 / docker compose
- 没有任何管理台、账号或登录系统；频道与消息管理全部通过 `kodama` CLI 完成

## 功能

- **Telegram 采集**：单个 Bot 通过 `getUpdates` 长轮询多个公开频道（allowlist 白名单），支持 `channel_post` 与 `edited_channel_post`（编辑生成不可变的新 revision），失败自动重试，单条更新 10 次失败后只阻塞对应频道，可用 CLI 查看/重试/跳过
- **公开读 API**（`/api/v1/*`，无需认证，固定窗口限流 + 精确 origin CORS）：
  - 频道列表、频道消息分页、全站最新消息（可按频道过滤）、消息详情、前后文导航
  - 全文搜索（SQLite FTS5 trigram，3 字以上支持相关度/最新排序，1–2 字需单频道 + 31 天内）
  - 全局 / 单频道 RSS 2.0（最多 50 条，支持 ETag / 304 / HEAD）
  - 媒体代理 `/api/v1/media/<id>`（Range / ETag），或配置后直接返回 S3/CDN 公网地址
  - 表情回应 `reactions` 与评论数 `commentCount` 内嵌在每条消息上；`/api/v1/messages/:id/comments` 分页评论；`/api/v1/emoji/:id` 自定义表情代理
- **表情回应与评论（schema v2）**：`message_reaction_count` 实时入库（全量替换），`kodama reactions backfill` 从 `t.me/s` 页面回填历史回应；频道关联讨论组的评论自动入库（需把 Bot 加为讨论组管理员，`kodama doctor` 会提醒），支持编辑与回复关系
- **媒体缓存（可选）**：worker 用 Bot API `getFile` 下载 photo / animation / video（单文件 ≤20MB，photo ≤10MB）并上传到 S3 兼容存储（Cloudflare R2、阿里云 OSS、腾讯云 COS、MinIO 等）；超过 20MB 或下载失败标记为不可用，消息里仍保留 `sourceUrl`
- **消息隐藏**：`kodama message hide/unhide` 软隐藏任意消息，从公开列表、搜索、RSS、媒体中立即消失且可恢复
- **CLI `kodama`**：`serve` / `worker` / `migrate` / `channel`（含 `refresh`）/ `message` / `media` / `reactions backfill` / `updates` / `doctor`
- **GitHub Actions**：`CI`（typecheck + test + build）与 `Docker image`（构建并推送 `ghcr.io/maochenyu-me/tg-backend`）

## 快速开始（本地）

需要 Node.js 22.20+ 与 pnpm 10.28.2。

```bash
pnpm install
cp .env.example .env
# 编辑 .env：填 TELEGRAM_BOT_TOKEN、PUBLIC_ORIGIN、TELEGRAM_BOT_TOKEN ...
pnpm build

node --env-file=.env dist/cli.js migrate
node --env-file=.env dist/cli.js channel add --telegram-id -1001234567890
node --env-file=.env dist/cli.js doctor
node --env-file=.env dist/cli.js serve
```

- Health：`http://localhost:3000/api/v1/health`
- 频道列表：`curl http://localhost:3000/api/v1/channels`
- 最新消息：`curl "http://localhost:3000/api/v1/messages/latest?limit=20"`

### Docker

```bash
cp .env.example .env   # 编辑配置
docker compose up -d --build
docker compose logs -f koharu
docker compose exec koharu node dist/cli.js channel add --telegram-id -1001234567890
```

镜像由 GitHub Actions 构建推送到 `ghcr.io/maochenyu-me/tg-backend`（`:latest`、分支名、`sha-*` 与版本 tag）。服务器部署与 NPM 反向代理步骤见 [docs/deployment.md](./docs/deployment.md)。

## 配置

完整带注释的环境变量见 [`.env.example`](./.env.example)。最关键的几项：

| 变量 | 说明 |
| --- | --- |
| `PUBLIC_ORIGIN` | 对外 canonical 地址（HTTPS，如 `https://api.example.com`），用于 RSS 链接与消息回退链接 |
| `TELEGRAM_BOT_TOKEN` | @BotFather 的 Bot token；Bot 必须是所有目标频道的管理员 |
| `PUBLIC_CORS_ORIGINS` | 允许跨域读取的精确 origin，逗号分隔；默认拒绝跨域 |
| `DATABASE_PATH` | SQLite 文件路径，默认 `./data/koharu.sqlite`（镜像内默认 `/data/koharu.sqlite`） |
| `PUBLIC_RATE_LIMIT_MAX` / `PUBLIC_RATE_LIMIT_WINDOW_SECONDS` | 公开接口单进程固定窗口限流，默认 120 次 / 60 秒 |
| `TRUST_PROXY` | 仅当服务只经可信反代访问时设为 `true` |
| `S3_ENDPOINT` / `S3_BUCKET` / `S3_KEY` / `S3_SECRET` | 四项全有才启用媒体缓存；全空则禁用；只填一部分会启动失败 |
| `S3_REGION` / `S3_PREFIX` / `S3_FORCE_PATH_STYLE` / `S3_ALLOW_INSECURE` | S3 细节，默认 `us-east-1` / `koharu/media` / `true` / `false` |
| `MEDIA_PUBLIC_BASE_URL` | 设置后媒体 URL 直接指向 S3/CDN 公网基址；留空则走 `/api/v1/media/<id>` 代理 |

## 文档

- [docs/cli.md](./docs/cli.md) — `kodama` 全部命令、选项、示例与退出码
- [docs/api.md](./docs/api.md) — 公开 API 契约（参数、响应、错误码）
- [docs/deployment.md](./docs/deployment.md) — Docker 部署、NPM 反代、S3 配置、备份升级
- [docs/microblog-integration.md](./docs/microblog-integration.md) — 给 AI 用的微博客网站对接说明（接口调用 + 数据结构 + 渲染要点 + 可直接复制的任务提示词）

## 开发

```bash
pnpm typecheck   # TypeScript 检查
pnpm test        # vitest 单元 + 集成测试（全部使用内存 SQLite，无需外部服务）
pnpm build       # 编译到 dist/
pnpm dev         # tsx 运行 src/cli.ts serve（读取 .env）
```

## 许可证

[AGPL-3.0](./LICENSE)
