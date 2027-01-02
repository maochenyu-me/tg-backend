#!/usr/bin/env node
import {
  type MediaConfig,
  parseTelegramChannelId,
  resolveDatabasePath,
  resolveMediaConfig,
  resolvePort,
  resolvePublicOrigin,
  resolveServerConfig,
  resolveTelegramConfig,
} from './config.js';
import { type Db, openDatabase } from './db/database.js';
import { migrate, SCHEMA_VERSION } from './db/migrations.js';
import { MediaStorage } from './media/s3.js';
import { MediaWorker } from './media/worker.js';
import { type DoctorCheck, runDoctor } from './ops/doctor.js';
import { startServer } from './server.js';
import { GrammyTelegramApi, type TelegramApi } from './telegram/api.js';
import { addChannel, listChannels, refreshChannel, setChannelEnabled } from './telegram/channels.js';
import { TelegramPoller } from './telegram/poller.js';
import { backfillReactions } from './telegram/reactions-backfill.js';
import { UpdateWorker } from './telegram/worker.js';
import { safeErrorMessage } from './util.js';
import { VERSION } from './version.js';

const BOOLEAN_FLAGS = new Set(['all', 'help', 'json', 'no-worker', 'version']);

const HELP = `kodama ${VERSION}

Usage:
  kodama <command> [options]

Commands:
  serve       Start the HTTP API and the Telegram collector in one process
  worker      Run only the Telegram collector and media downloader (no HTTP)
  migrate     Apply pending SQLite schema migrations
  channel     Add, list, enable, disable or refresh Telegram channels
  message     Hide or unhide archived messages
  media       Inspect media cache state or queue failed downloads for retry
  reactions   Backfill message reactions from public t.me pages
  updates     Inspect, retry or skip queued Telegram updates
  doctor      Run read-only deployment diagnostics
  help        Show this help

Global options:
  -h, --help                Show this help
  -v, --version             Show the version
  --json                    Print a machine-readable JSON result (where supported)

Channel commands:
  kodama channel add --telegram-id -1001234567890
  kodama channel list [--json]
  kodama channel enable --telegram-id -1001234567890
  kodama channel disable --telegram-id -1001234567890
  kodama channel refresh [<chatId>] [--json]

Message commands:
  kodama message hide <message-id> [--reason "why"]
  kodama message unhide <message-id>

Reactions commands:
  kodama reactions backfill [--channel <chatId>] [--json]

Media commands:
  kodama media status [--json]
  kodama media retry <media-id>
  kodama media retry --all

Update commands:
  kodama updates list [--status pending|blocked|skipped] [--json]
  kodama updates retry <update-id>
  kodama updates skip <update-id>

Serve options:
  --port <port>             Override PORT
  --no-worker               Serve HTTP only; do not run the Telegram collector

Environment:
  DATABASE_PATH             SQLite file path (default ./data/koharu.sqlite)
  PUBLIC_ORIGIN             Canonical public origin, e.g. https://api.example.com
  TELEGRAM_BOT_TOKEN        Bot token from @BotFather
  PUBLIC_CORS_ORIGINS       Comma-separated exact origins allowed for CORS
  PUBLIC_RATE_LIMIT_MAX     Public requests per window (default 120)
  PUBLIC_RATE_LIMIT_WINDOW_SECONDS  Window length in seconds (default 60)
  TRUST_PROXY               true when behind a trusted reverse proxy
  KOHARU_WORKER_ENABLED     false to disable the in-process collector in serve
  S3_ENDPOINT, S3_BUCKET, S3_KEY, S3_SECRET  Enable S3-compatible media storage
  S3_REGION, S3_PREFIX, S3_FORCE_PATH_STYLE, S3_ALLOW_INSECURE
  MEDIA_PUBLIC_BASE_URL     Return direct S3/CDN media URLs under this base URL

See docs/cli.md for the complete command reference.`;

interface ParsedCli {
  bools: Set<string>;
  flags: Map<string, string>;
  positionals: string[];
}

function parseCli(argv: string[]): ParsedCli {
  const flags = new Map<string, string>();
  const bools = new Set<string>();
  const positionals: string[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] as string;
    if (token === '-h') {
      bools.add('help');
      continue;
    }
    if (token === '-v') {
      bools.add('version');
      continue;
    }
    if (token === '-p') {
      const value = argv[index + 1];
      if (value === undefined) {
        throw new Error('Option -p requires a value');
      }
      flags.set('port', value);
      index += 1;
      continue;
    }
    if (token.startsWith('--')) {
      const body = token.slice(2);
      const equals = body.indexOf('=');
      if (equals >= 0) {
        flags.set(body.slice(0, equals), body.slice(equals + 1));
        continue;
      }
      if (BOOLEAN_FLAGS.has(body)) {
        bools.add(body);
        continue;
      }
      const value = argv[index + 1];
      if (value === undefined) {
        throw new Error(`Option --${body} requires a value`);
      }
      flags.set(body, value);
      index += 1;
      continue;
    }
    positionals.push(token);
  }

  return { bools, flags, positionals };
}

function requiredFlag(cli: ParsedCli, name: string): string {
  const value = cli.flags.get(name);
  if (value === undefined || value.trim() === '') {
    throw new Error(`Missing required option --${name}`);
  }
  return value;
}

function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

function formatTable(headers: string[], rows: string[][]): string {
  const widths = headers.map((header, column) =>
    Math.max(header.length, ...rows.map((row) => (row[column] ?? '').length)),
  );
  const formatRow = (cells: string[]) =>
    cells
      .map((cell, column) => cell.padEnd(widths[column] ?? 0))
      .join('  ')
      .trimEnd();
  return [formatRow(headers), ...rows.map(formatRow)].join('\n');
}

function openCliDatabase(): Db {
  const db = openDatabase(resolveDatabasePath());
  migrate(db);
  return db;
}

function commandMigrate(): number {
  const databasePath = resolveDatabasePath();
  const db = openDatabase(databasePath);
  try {
    const result = migrate(db);
    if (result.from === result.to) {
      console.log(`Database schema is up to date (v${SCHEMA_VERSION}): ${databasePath}`);
    } else {
      console.log(`Migrated database schema v${result.from} -> v${result.to}: ${databasePath}`);
    }
    return 0;
  } finally {
    db.close();
  }
}

async function commandServe(cli: ParsedCli): Promise<number> {
  const config = resolveServerConfig();
  const portOverride = cli.flags.get('port');
  if (portOverride !== undefined) {
    config.port = resolvePort(portOverride);
  }
  const workerEnabled = config.workerEnabled && !cli.bools.has('no-worker');
  const running = await startServer({ config, workerEnabled });
  console.log(
    `[kodama] ${VERSION} ready (port ${running.port}, database ${config.databasePath}, media ${config.media.enabled ? 'enabled' : 'disabled'}, worker ${workerEnabled ? 'enabled' : 'disabled'})`,
  );

  await new Promise<void>((resolve) => {
    const shutdown = (signal: string) => {
      console.log(`[kodama] received ${signal}, shutting down`);
      void running.stop().then(resolve);
    };
    process.once('SIGINT', () => shutdown('SIGINT'));
    process.once('SIGTERM', () => shutdown('SIGTERM'));
  });
  return typeof process.exitCode === 'number' ? process.exitCode : 0;
}

async function commandWorker(): Promise<number> {
  const databasePath = resolveDatabasePath();
  const telegram = resolveTelegramConfig();
  const media = resolveMediaConfig();
  const db = openDatabase(databasePath);
  migrate(db);
  const api = new GrammyTelegramApi(telegram.botToken);
  const storage = media.enabled && media.s3 ? new MediaStorage(media.s3) : null;
  const abort = new AbortController();
  const log = (message: string) => console.log(`[kodama] ${message}`);
  process.once('SIGINT', () => abort.abort(new Error('SIGINT')));
  process.once('SIGTERM', () => abort.abort(new Error('SIGTERM')));

  const poller = new TelegramPoller({ api, db, log, signal: abort.signal });
  const updateWorker = new UpdateWorker({ db, log, mediaEnabled: storage !== null });
  const tasks: Promise<void>[] = [poller.run(), updateWorker.run(abort.signal)];
  if (storage) {
    tasks.push(new MediaWorker({ api, db, log, storage }).run(abort.signal));
  }

  try {
    await Promise.all(tasks);
    return 0;
  } catch (error) {
    if (abort.signal.aborted) {
      return 0;
    }
    console.error(`Error: ${safeErrorMessage(error)}`);
    return 1;
  } finally {
    try {
      db.close();
    } catch {
      // Ignore close errors.
    }
  }
}

async function commandChannel(
  cli: ParsedCli,
  subcommand: string | undefined,
  rest: string[],
): Promise<number> {
  const db = openCliDatabase();
  try {
    switch (subcommand) {
      case 'add': {
        const telegramId = parseTelegramChannelId(requiredFlag(cli, 'telegram-id'));
        const api = new GrammyTelegramApi(resolveTelegramConfig().botToken);
        const item = await addChannel(db, api, telegramId);
        if (cli.bools.has('json')) {
          printJson(item);
        } else {
          console.log(`Added channel ${item.title || '(untitled)'} (${item.telegramChatId})`);
          console.log(`  id:       ${item.id}`);
          console.log(`  username: ${item.username ?? '-'}`);
          console.log(`  linked:   ${item.linkedChatId ?? '-'}`);
          console.log(`  enabled:  ${item.enabled}`);
        }
        return 0;
      }
      case 'list': {
        const items = listChannels(db);
        if (cli.bools.has('json')) {
          printJson({ items });
          return 0;
        }
        if (items.length === 0) {
          console.log('No channels configured. Add one with: kodama channel add --telegram-id <id>');
          return 0;
        }
        console.log(
          formatTable(
            ['ID', 'TELEGRAM ID', 'ENABLED', 'MESSAGES', 'LAST MESSAGE', 'TITLE', 'USERNAME'],
            items.map((item) => [
              item.id,
              item.telegramChatId,
              item.enabled ? 'yes' : 'no',
              String(item.messageCount),
              item.lastMessageAt ?? '-',
              item.title || '-',
              item.username ?? '-',
            ]),
          ),
        );
        return 0;
      }
      case 'enable':
      case 'disable': {
        const telegramId = parseTelegramChannelId(requiredFlag(cli, 'telegram-id'));
        const enabled = subcommand === 'enable';
        const updated = setChannelEnabled(db, telegramId, enabled);
        if (!updated) {
          console.error(`Error: channel ${telegramId.toString()} was not found`);
          return 1;
        }
        console.log(`Channel ${telegramId.toString()} ${enabled ? 'enabled' : 'disabled'}.`);
        return 0;
      }
      case 'refresh': {
        const api = new GrammyTelegramApi(resolveTelegramConfig().botToken);
        const explicit = rest[0] ?? cli.flags.get('telegram-id');
        if (explicit !== undefined) {
          const telegramId = parseTelegramChannelId(explicit);
          const result = await refreshChannel(db, api, telegramId);
          if (!result) {
            console.error(`Error: channel ${telegramId.toString()} was not found`);
            return 1;
          }
          if (cli.bools.has('json')) {
            printJson(result);
          } else {
            console.log(formatRefresh(result));
          }
          return 0;
        }
        const items = listChannels(db);
        if (items.length === 0) {
          console.log('No channels configured.');
          return 0;
        }
        const results = [];
        for (const item of items) {
          const refreshed = await refreshChannel(db, api, BigInt(item.telegramChatId));
          if (refreshed) {
            results.push(refreshed);
          }
        }
        if (cli.bools.has('json')) {
          printJson({ items: results });
        } else {
          for (const result of results) {
            console.log(formatRefresh(result));
          }
        }
        return 0;
      }
      default:
        console.error('Usage: kodama channel <add|list|enable|disable|refresh> [options]');
        return 1;
    }
  } finally {
    db.close();
  }
}

function commandMessage(cli: ParsedCli, subcommand: string | undefined, rest: string[]): number {
  const messageId = rest[0];
  if (subcommand !== 'hide' && subcommand !== 'unhide') {
    console.error('Usage: kodama message <hide|unhide> <message-id> [--reason "why"]');
    return 1;
  }
  if (!messageId) {
    console.error(`Usage: kodama message ${subcommand} <message-id>${subcommand === 'hide' ? ' [--reason "why"]' : ''}`);
    return 1;
  }

  const db = openCliDatabase();
  try {
    const row = db
      .prepare('SELECT id, tombstoned_at AS tombstonedAt FROM messages WHERE id = ?')
      .get(messageId) as { id: string; tombstonedAt: string | null } | undefined;
    if (!row) {
      console.error(`Error: message ${messageId} was not found`);
      return 1;
    }
    const now = new Date().toISOString();
    if (subcommand === 'hide') {
      if (row.tombstonedAt !== null) {
        console.log(`Message ${messageId} is already hidden.`);
        return 0;
      }
      const reason = cli.flags.get('reason')?.trim() || null;
      db.prepare(
        'UPDATE messages SET tombstoned_at = ?, tombstone_reason = ?, updated_at = ? WHERE id = ?',
      ).run(now, reason, now, messageId);
      console.log(`Hidden message ${messageId}. It no longer appears in the public API, search or RSS.`);
      return 0;
    }
    if (row.tombstonedAt === null) {
      console.log(`Message ${messageId} is not hidden.`);
      return 0;
    }
    db.prepare(
      'UPDATE messages SET tombstoned_at = NULL, tombstone_reason = NULL, updated_at = ? WHERE id = ?',
    ).run(now, messageId);
    console.log(`Restored message ${messageId}.`);
    return 0;
  } finally {
    db.close();
  }
}

interface MediaStatusRow {
  bytes: number;
  count: number;
  status: string;
}

function commandMedia(cli: ParsedCli, subcommand: string | undefined, rest: string[]): number {
  const db = openCliDatabase();
  try {
    switch (subcommand) {
      case 'status': {
        const media = resolveMediaConfig();
        const counts = { pending: 0, ready: 0, unavailable: 0 };
        let readyBytes = 0;
        const rows = db
          .prepare(
            `SELECT cache_status AS status, COUNT(*) AS count,
                    COALESCE(SUM(byte_length), 0) AS bytes
             FROM message_media GROUP BY cache_status`,
          )
          .all() as MediaStatusRow[];
        for (const row of rows) {
          if (row.status === 'pending' || row.status === 'ready' || row.status === 'unavailable') {
            counts[row.status] = row.count;
          }
          if (row.status === 'ready') {
            readyBytes = row.bytes;
          }
        }
        if (cli.bools.has('json')) {
          printJson({ counts, enabled: media.enabled, readyBytes });
          return 0;
        }
        if (!media.enabled) {
          console.log('Media storage is disabled (S3 is not configured).');
        }
        console.log(`ready:       ${counts.ready} (${readyBytes} bytes)`);
        console.log(`pending:     ${counts.pending}`);
        console.log(`unavailable: ${counts.unavailable}`);
        return 0;
      }
      case 'retry': {
        const media = resolveMediaConfig();
        if (!media.enabled) {
          console.error('Error: media storage is disabled (S3 is not configured)');
          return 1;
        }
        const now = new Date().toISOString();
        if (cli.bools.has('all')) {
          const info = db
            .prepare(
              `UPDATE message_media
               SET cache_status = 'pending', attempts = 0, last_error = NULL,
                   next_attempt_at = NULL, updated_at = ?
               WHERE cache_status = 'unavailable'
                 AND kind IN ('photo', 'animation', 'video')
                 AND telegram_file_id IS NOT NULL`,
            )
            .run(now);
          console.log(`Queued ${info.changes} media item(s) for retry.`);
          return 0;
        }
        const mediaId = rest[0];
        if (!mediaId) {
          console.error('Usage: kodama media retry <media-id> | kodama media retry --all');
          return 1;
        }
        const row = db
          .prepare(
            `SELECT id, kind, telegram_file_id AS fileId, cache_status AS cacheStatus
             FROM message_media WHERE id = ?`,
          )
          .get(mediaId) as
          | { cacheStatus: string; fileId: string | null; id: string; kind: string }
          | undefined;
        if (!row) {
          console.error(`Error: media ${mediaId} was not found`);
          return 1;
        }
        if (!row.fileId || !['photo', 'animation', 'video'].includes(row.kind)) {
          console.error(
            'Error: this media item is not cacheable (only photo, animation and video with a Telegram file id can be cached)',
          );
          return 1;
        }
        db.prepare(
          `UPDATE message_media
           SET cache_status = 'pending', attempts = 0, last_error = NULL,
               next_attempt_at = NULL, updated_at = ?
           WHERE id = ?`,
        ).run(now, mediaId);
        console.log(`Queued media ${mediaId} for retry.`);
        return 0;
      }
      default:
        console.error('Usage: kodama media <status|retry> [options]');
        return 1;
    }
  } finally {
    db.close();
  }
}

interface UpdateListRow {
  attempts: number;
  channelId: string;
  lastError: string | null;
  nextAttemptAt: string | null;
  receivedAt: string;
  status: string;
  updateId: string;
}

function commandUpdates(cli: ParsedCli, subcommand: string | undefined, rest: string[]): number {
  const db = openCliDatabase();
  try {
    switch (subcommand) {
      case 'list': {
        const status = cli.flags.get('status');
        if (status !== undefined && !['pending', 'blocked', 'skipped'].includes(status)) {
          console.error('Error: --status must be pending, blocked or skipped');
          return 1;
        }
        const baseSelect = `SELECT update_id AS updateId, channel_id AS channelId, status,
                                   attempts, last_error AS lastError,
                                   next_attempt_at AS nextAttemptAt, received_at AS receivedAt
                            FROM telegram_updates`;
        const order = 'ORDER BY CAST(update_id AS INTEGER) ASC';
        const rows = (
          status === undefined
            ? db.prepare(`${baseSelect} ${order}`).all()
            : db.prepare(`${baseSelect} WHERE status = ? ${order}`).all(status)
        ) as UpdateListRow[];
        if (cli.bools.has('json')) {
          printJson({ items: rows });
          return 0;
        }
        if (rows.length === 0) {
          console.log('No queued updates.');
          return 0;
        }
        console.log(
          formatTable(
            ['UPDATE ID', 'CHANNEL', 'STATUS', 'ATTEMPTS', 'RECEIVED', 'ERROR'],
            rows.map((row) => [
              row.updateId,
              row.channelId,
              row.status,
              String(row.attempts),
              row.receivedAt,
              row.lastError ?? '-',
            ]),
          ),
        );
        return 0;
      }
      case 'retry': {
        const updateId = rest[0];
        if (!updateId) {
          console.error('Usage: kodama updates retry <update-id>');
          return 1;
        }
        const row = db
          .prepare('SELECT status FROM telegram_updates WHERE update_id = ?')
          .get(updateId) as { status: string } | undefined;
        if (!row) {
          console.error(`Error: update ${updateId} was not found`);
          return 1;
        }
        db.prepare(
          `UPDATE telegram_updates
           SET status = 'pending', attempts = 0, last_error = NULL, next_attempt_at = NULL
           WHERE update_id = ?`,
        ).run(updateId);
        console.log(`Queued update ${updateId} for retry.`);
        return 0;
      }
      case 'skip': {
        const updateId = rest[0];
        if (!updateId) {
          console.error('Usage: kodama updates skip <update-id>');
          return 1;
        }
        const row = db
          .prepare('SELECT status FROM telegram_updates WHERE update_id = ?')
          .get(updateId) as { status: string } | undefined;
        if (!row) {
          console.error(`Error: update ${updateId} was not found`);
          return 1;
        }
        db.prepare(
          "UPDATE telegram_updates SET status = 'skipped', next_attempt_at = NULL WHERE update_id = ?",
        ).run(updateId);
        console.log(`Skipped update ${updateId}.`);
        return 0;
      }
      default:
        console.error('Usage: kodama updates <list|retry|skip> [options]');
        return 1;
    }
  } finally {
    db.close();
  }
}

function formatRefresh(result: {
  changed: boolean;
  linkedChatId: string | null;
  telegramChatId: string;
  title: string;
  username: string | null;
}): string {
  return `Refreshed channel ${result.title || '(untitled)'} (${result.telegramChatId}): title=${result.title || '-'}, username=${result.username ?? '-'}, linkedChatId=${result.linkedChatId ?? '-'}${result.changed ? '' : ' (unchanged)'}`;
}

async function commandReactions(cli: ParsedCli, subcommand: string | undefined): Promise<number> {
  if (subcommand !== 'backfill') {
    console.error('Usage: kodama reactions backfill [--channel <chatId>] [--json]');
    return 1;
  }
  const db = openCliDatabase();
  try {
    const channelFilter = cli.flags.get('channel')?.trim();
    const json = cli.bools.has('json');
    const summary = await backfillReactions(db, {
      ...(channelFilter ? { channelFilter } : {}),
      ...(json ? {} : { log: (message: string) => console.log(`[kodama] ${message}`) }),
    });
    if (channelFilter && summary.channels.length === 0 && summary.skipped.length === 0) {
      console.error(`Error: channel ${channelFilter} was not found`);
      return 1;
    }
    if (json) {
      printJson(summary);
      return 0;
    }
    if (summary.channels.length === 0 && summary.skipped.length === 0) {
      console.log('No channels configured.');
      return 0;
    }
    for (const skipped of summary.skipped) {
      console.log(`Skipped ${skipped.telegramChatId}: ${skipped.reason}`);
    }
    console.log(
      formatTable(
        ['CHANNEL', 'USERNAME', 'UPDATED', 'WITH REACTIONS', 'UNAVAILABLE', 'PAGES', 'REQUESTS'],
        summary.channels.map((channel) => [
          channel.title || channel.telegramChatId,
          channel.username ?? '-',
          String(channel.messagesUpdated),
          String(channel.messagesWithReactions),
          String(channel.messagesUnavailable),
          String(channel.pagesFetched),
          String(channel.requests),
        ]),
      ),
    );
    for (const channel of summary.channels) {
      if (channel.error) {
        console.error(`Error: ${channel.title}: ${channel.error}`);
      }
    }
    return summary.channels.some((channel) => channel.error) ? 1 : 0;
  } finally {
    db.close();
  }
}

async function commandDoctor(): Promise<number> {
  const checks: DoctorCheck[] = [];

  try {
    const origin = resolvePublicOrigin();
    checks.push({
      critical: true,
      detail: origin,
      name: 'public origin',
      ok: true,
    });
  } catch (error) {
    checks.push({
      critical: true,
      detail: safeErrorMessage(error),
      name: 'public origin',
      ok: false,
    });
  }

  let media: MediaConfig | null = null;
  try {
    media = resolveMediaConfig();
  } catch (error) {
    checks.push({
      critical: true,
      detail: safeErrorMessage(error),
      name: 'media config',
      ok: false,
    });
  }

  let api: TelegramApi | null = null;
  try {
    api = new GrammyTelegramApi(resolveTelegramConfig().botToken);
  } catch (error) {
    checks.push({
      critical: true,
      detail: safeErrorMessage(error),
      name: 'telegram config',
      ok: false,
    });
  }

  const databasePath = resolveDatabasePath();
  const db = openDatabase(databasePath);
  try {
    if (api !== null) {
      const storage = media?.enabled && media.s3 ? new MediaStorage(media.s3) : null;
      checks.push(...(await runDoctor({ api, databasePath, db, storage })));
    } else {
      const version = db.pragma('user_version', { simple: true }) as number;
      checks.push({
        critical: true,
        detail: `${databasePath} (schema v${version}, expected v${SCHEMA_VERSION})`,
        name: 'database',
        ok: version === SCHEMA_VERSION,
      });
    }
  } finally {
    db.close();
  }

  let failed = false;
  for (const check of checks) {
    console.log(`[${check.ok ? 'ok  ' : 'FAIL'}] ${check.name}: ${check.detail}`);
    if (!check.ok && check.critical) {
      failed = true;
    }
  }
  return failed ? 1 : 0;
}

async function main(argv: string[]): Promise<number> {
  let cli: ParsedCli;
  try {
    cli = parseCli(argv);
  } catch (error) {
    console.error(`Error: ${safeErrorMessage(error)}`);
    return 1;
  }

  if (cli.bools.has('version')) {
    console.log(VERSION);
    return 0;
  }

  const [command, subcommand, ...rest] = cli.positionals;
  if (cli.bools.has('help') || command === undefined || command === 'help') {
    console.log(HELP);
    return 0;
  }

  switch (command) {
    case 'migrate':
      return commandMigrate();
    case 'serve':
      return commandServe(cli);
    case 'worker':
      return commandWorker();
    case 'channel':
      return commandChannel(cli, subcommand, rest);
    case 'message':
      return commandMessage(cli, subcommand, rest);
    case 'media':
      return commandMedia(cli, subcommand, rest);
    case 'reactions':
      return commandReactions(cli, subcommand);
    case 'updates':
      return commandUpdates(cli, subcommand, rest);
    case 'doctor':
      return commandDoctor();
    default:
      console.error(`Error: unknown command "${command}"\n`);
      console.log(HELP);
      return 1;
  }
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    console.error(`Error: ${safeErrorMessage(error)}`);
    process.exitCode = 1;
  });
