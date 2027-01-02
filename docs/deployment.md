# 部署手册

推荐拓扑：Docker 定时构建的镜像 → 应用服务器 `186.241.74.197` 上跑单个容器 → 由 `186.241.74.160` 的 Nginx Proxy Manager（NPM）反向代理对外提供 HTTPS → 媒体文件存 S3 兼容对象存储。

```text
浏览器 / 博客 / 说说
        │  https://<你的域名>
        ▼
NPM @ 186.241.74.160  ──►  koharu-suite 容器 @ 186.241.74.197:3280
                               │           │
                               │           └─► S3 兼容存储（R2 / OSS / COS / MinIO）
                               └─► /data/koharu.sqlite（Docker volume）
                               └─► api.telegram.org（Bot getUpdates / getFile）
```

## 1. Docker 镜像（GitHub Actions）

工作流 `.github/workflows/docker.yml`：

| 触发 | 行为 |
| --- | --- |
| push 到 `main` | 构建并推送 `ghcr.io/maochenyu-me/tg-backend:latest`、`:main`、`:sha-<commit>` |
| push tag `v*` | 额外推送 `:<tag>` |
| 手动 `workflow_dispatch` | 同上（按当前 ref） |
| Pull Request | 只构建验证，不推送 |

镜像平台 `linux/amd64`。首次发布后到 GitHub → Packages 把该包可见性设为 Public（或服务器上 `docker login ghcr.io` 用有 `read:packages` 权限的 token），服务器才能免登录 `docker pull`。

也可以本地构建：`docker compose build`。

## 2. 服务器部署（186.241.74.197）

服务器上已有 Docker 与 compose 插件；本服务占用一个端口（默认 `3280`）和一个数据卷。

```bash
mkdir -p /opt/koharu-suite && cd /opt/koharu-suite
```

把仓库里的 `compose.yaml` 复制过来（或者直接使用 `docker run`），再创建 `.env`：

```dotenv
# ---- 对外 ----
PUBLIC_ORIGIN=https://api.example.com       # 换成你的域名（HTTPS）
PUBLIC_CORS_ORIGINS=https://blog.example.com # 允许跨域的站点，逗号分隔
TRUST_PROXY=true

# ---- Telegram ----
TELEGRAM_BOT_TOKEN=123456:ABC...

# ---- 存储 ----
DATABASE_PATH=/data/koharu.sqlite
KOHARU_HTTP_PORT=3280

# ---- 媒体（S3，可选）----
S3_ENDPOINT=https://<accountid>.r2.cloudflarestorage.com
S3_BUCKET=koharu-media
S3_KEY=<access-key-id>
S3_SECRET=<secret-access-key>
S3_REGION=auto
S3_PREFIX=koharu/media
S3_FORCE_PATH_STYLE=true
MEDIA_PUBLIC_BASE_URL=
```

启动：

```bash
docker compose pull
docker compose up -d
docker compose logs -f koharu
```

容器启动时会自动执行 SQLite 迁移（`serve` 内置），数据卷 `koharu-data` 挂载在 `/data`。

添加频道并自检：

```bash
docker compose exec koharu node dist/cli.js channel add --telegram-id -1001234567890
docker compose exec koharu node dist/cli.js doctor
```

本机 smoke：

```bash
curl http://127.0.0.1:3280/readyz
curl http://127.0.0.1:3280/api/v1/channels
```

> 注意：`.env` 里的 `KOHARU_HTTP_PORT` 只影响宿主机发布端口；容器内部端口固定 `3000`。

## 3. NPM 反向代理（186.241.74.160）

域名准备好之后，在 NPM（`186.241.74.160` 的 Nginx Proxy Manager）新建 Proxy Host：

- Domain Names：`api.example.com`（你的域名）
- Scheme：`http`，Forward Hostname / IP：`186.241.74.197`，Forward Port：`3280`
- 打开 Block Common Exploits；Websockets 不需要
- SSL 页签：申请 Let's Encrypt 证书，开启 Force SSL、HTTP/2
- 域名 DNS 指向 `186.241.74.160`

完成后把 `.env` 的 `PUBLIC_ORIGIN` 改成 `https://api.example.com` 并 `docker compose up -d` 重启（RSS 链接、媒体相对地址都以它为准）。

NPM 会在代理请求上带 `X-Forwarded-For`，因此服务端 `TRUST_PROXY=true`，限流按真实客户端 IP 计数。

## 4. 媒体存储（S3 兼容）

媒体缓存默认关闭：`S3_ENDPOINT`、`S3_BUCKET`、`S3_KEY`、`S3_SECRET` 全空即禁用，消息里所有 `originalUrl` 为 `null`，`cacheStatus` 为 `unavailable`。**只填一部分会启动失败**（配置校验 fail closed）。

启用后 worker 会用 Bot API `getFile` 下载 `photo`（≤10MB）、`animation` / `video`（≤20MB）并上传：

- 对象 key：`<S3_PREFIX>/<sha256>`（内容寻址，同文件只存一份）
- 单文件超过 20MB 或 `getFile` 失败重试 3 次后标记 `unavailable`（Telegram Bot API 下载文件上限 20MB，超限视频无法缓存，消息仍带 `sourceUrl` 链接）

### 对外出图的两种模式

**A. 代理模式（默认，`MEDIA_PUBLIC_BASE_URL` 留空）**

`originalUrl` 是 `https://api.example.com/api/v1/media/<mediaId>`，由服务从 S3 读出来流式返回（支持 Range/ETag）。S3 凭证和桶信息不暴露，适合 bucket 不公开的场景。流量走你的 API 域名（经过 NPM；若域名在 Cloudflare 后面，建议确认 CF 缓存可用，或给媒体加长度合适的缓存策略）。

**B. 直链模式（`MEDIA_PUBLIC_BASE_URL` 有值）**

`originalUrl` 直接是 `<MEDIA_PUBLIC_BASE_URL>/<key>`，图片/视频由 S3 的公网域名或 CDN 直接提供，省掉服务器流量，国内访问体验取决于所选服务：

| 服务 | 端点示例 | 备注 |
| --- | --- | --- |
| 阿里云 OSS / 腾讯云 COS | `https://oss-cn-xxx.aliyuncs.com` / `https://cos.ap-xxx.myqcloud.com` | 国内访问最稳；配置公开读 bucket + 自定义域名/CDN（自定义域名需备案）；`S3_FORCE_PATH_STYLE=false` 通常可用 |
| Cloudflare R2 | `https://<accountid>.r2.cloudflarestorage.com` | 免流量费；在 R2 控制台开启 Public Access 或绑定自定义域名，把该域名填到 `MEDIA_PUBLIC_BASE_URL`；`S3_REGION=auto` |
| MinIO（自建/私有） | `http://host:9000` | 需 `S3_ALLOW_INSECURE=true`、`S3_FORCE_PATH_STYLE=true` |

使用直链模式时 bucket 必须允许公开读取（或通过 CDN 回源）。修改 `S3_*` / `MEDIA_PUBLIC_BASE_URL` 后重启容器：`docker compose up -d`。

## 5. 备份

权威数据只有 `/data/koharu.sqlite`（WAL 模式，同目录会有 `-wal` / `-shm` 文件）；媒体对象在 S3 里可以重新下载（`kodama media retry --all`），不是必须备份的数据。

在线安全备份（SQLite backup API）：

```bash
docker compose exec koharu node -e "
const Database = require('better-sqlite3');
const db = new Database(process.env.DATABASE_PATH);
db.backup('/data/backup-' + new Date().toISOString().slice(0, 10) + '.sqlite').then(() => { console.log('done'); process.exit(0); });
"
docker compose cp koharu:/data/backup-2027-01-01.sqlite ./koharu-backup-2027-01-01.sqlite
docker compose exec koharu rm /data/backup-2027-01-01.sqlite
```

更简单的方式（短暂停机）：

```bash
docker compose stop koharu
docker run --rm -v koharu-suite_koharu-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/koharu-data-$(date +%F).tgz -C /data .
docker compose start koharu
```

（volume 名默认是 `<目录名>_koharu-data`，以 `docker volume ls` 为准。）

恢复：停止容器，把备份文件放回数据卷的 `/data/koharu.sqlite`（删除旧的 `-wal`/`-shm`），再启动。

## 6. 升级与回滚

```bash
cd /opt/koharu-suite
docker compose pull
docker compose up -d
docker compose logs --tail=50 koharu
```

`serve` 启动时自动执行 SQLite 迁移（当前 schema v2：v1→v2 会新增 `channels.linked_chat_id`、`message_reactions`、`comments`，幂等）。升级前建议做一次上面的备份。

回滚：在 `.env` 指定旧镜像 tag（如 `docker compose` 里把 `image:` 改成 `ghcr.io/maochenyu-me/tg-backend:sha-<旧提交>`），需要时用备份的 SQLite 文件恢复，再 `docker compose up -d`。

## 7. 排障

| 现象 | 处理 |
| --- | --- |
| 容器启动即退出，日志提示 `PUBLIC_ORIGIN is required` / `TELEGRAM_BOT_TOKEN is required` | 检查 `.env` 是否放在 compose 项目目录且变量拼写正确 |
| 日志提示 `S3 media storage configuration is incomplete` | `S3_ENDPOINT`/`S3_BUCKET`/`S3_KEY`/`S3_SECRET` 要么全填要么全空 |
| 日志提示 `Database is already bound to Telegram bot ...` | 数据库绑定过另一个 Bot；换回原 token，或重新初始化数据库 |
| `/api/v1/channels` 有频道但一直没有消息 | `docker compose exec koharu node dist/cli.js doctor`：Bot 是否频道管理员；`updates list` 是否有 blocked；Telegram 只保留约 24 小时未确认的 update，长时间离线期间的消息无法补回 |
| 搜索 1–2 个字的词报 `short_query_requires_bounded_scope` | 需要单频道 + ≤31 天时间窗 + `sort=newest`（见 docs/api.md） |
| 媒体一直 `pending` | 检查 worker 是否启用（`KOHARU_WORKER_ENABLED`）、`doctor` 里 `media storage` 是否 ok、`media status` |
| RSS 链接指向错误 host | 检查 `PUBLIC_ORIGIN` 并重启 |
| 429 太多 | 调整 `PUBLIC_RATE_LIMIT_MAX` / `PUBLIC_RATE_LIMIT_WINDOW_SECONDS`，或确认 `TRUST_PROXY` 与 NPM 的 `X-Forwarded-For` |

## 8. 其它说明

- **Bot 权限**：Bot 必须是每个频道管理员；`getUpdates` 是 Bot 级全局流，同一个 Bot 只能有一个消费者（只跑一个 `serve`，或 `serve --no-worker` + 另一个容器 `worker`）。
- **时区/时间**：所有时间存 UTC ISO 字符串，与你本地时区无关。
- **端口**：容器内 `PORT=3000`，compose 对外映射 `KOHARU_HTTP_PORT:3000`（默认 3280）。
- **不在服务里的东西**：没有管理台和登录；所有管理操作走 `kodama` CLI（见 [cli.md](./cli.md)）。
