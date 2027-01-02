import { describe, expect, it } from 'vitest';
import {
  parseTelegramChannelId,
  resolveDatabasePath,
  resolveMediaConfig,
  resolvePublicApiConfig,
  resolvePublicOrigin,
  resolveTelegramConfig,
} from '../src/config.js';
import { openDatabase } from '../src/db/database.js';
import { MIGRATIONS, migrate, SCHEMA_VERSION } from '../src/db/migrations.js';

describe('configuration', () => {
  it('resolves media storage states', () => {
    expect(resolveMediaConfig({}).enabled).toBe(false);

    expect(() => resolveMediaConfig({ S3_ENDPOINT: 'https://s3.example.com' })).toThrow(
      /incomplete/,
    );

    const config = resolveMediaConfig({
      MEDIA_PUBLIC_BASE_URL: 'https://cdn.example.com/koharu/',
      S3_BUCKET: 'bucket',
      S3_ENDPOINT: 'https://s3.example.com',
      S3_KEY: 'key',
      S3_SECRET: 'secret',
    });
    expect(config.enabled).toBe(true);
    expect(config.publicBaseUrl).toBe('https://cdn.example.com/koharu');
    expect(config.s3).toMatchObject({
      bucket: 'bucket',
      endpoint: 'https://s3.example.com',
      forcePathStyle: true,
      prefix: 'koharu/media',
      region: 'us-east-1',
    });

    expect(() =>
      resolveMediaConfig({
        S3_BUCKET: 'b',
        S3_ENDPOINT: 'http://minio.local:9000',
        S3_KEY: 'k',
        S3_SECRET: 's',
      }),
    ).toThrow(/S3_ALLOW_INSECURE/);

    const insecure = resolveMediaConfig({
      S3_ALLOW_INSECURE: 'true',
      S3_BUCKET: 'b',
      S3_ENDPOINT: 'http://minio.local:9000',
      S3_KEY: 'k',
      S3_PREFIX: '/custom/prefix/',
      S3_SECRET: 's',
    });
    expect(insecure.enabled).toBe(true);
    expect(insecure.s3?.prefix).toBe('custom/prefix');

    expect(() =>
      resolveMediaConfig({
        S3_BUCKET: 'b',
        S3_ENDPOINT: 'https://s3.example.com/path',
        S3_KEY: 'k',
        S3_SECRET: 's',
      }),
    ).toThrow(/canonical origin/);
  });

  it('validates the public origin', () => {
    expect(resolvePublicOrigin({ PUBLIC_ORIGIN: 'https://api.example.com' })).toBe(
      'https://api.example.com',
    );
    expect(resolvePublicOrigin({ PUBLIC_ORIGIN: 'http://localhost:3000' })).toBe(
      'http://localhost:3000',
    );
    expect(() => resolvePublicOrigin({ PUBLIC_ORIGIN: 'http://api.example.com' })).toThrow(
      /HTTPS/,
    );
    expect(() => resolvePublicOrigin({ PUBLIC_ORIGIN: 'https://api.example.com/x' })).toThrow(
      /canonical origin/,
    );
    expect(() => resolvePublicOrigin({})).toThrow(/required/);
  });

  it('parses public API settings with defaults and CORS allowlist', () => {
    expect(resolvePublicApiConfig({})).toEqual({
      corsOrigins: new Set(),
      rateLimitMax: 120,
      rateLimitWindowMs: 60_000,
      trustProxy: false,
    });
    const custom = resolvePublicApiConfig({
      PUBLIC_CORS_ORIGINS: 'https://a.example.com, https://b.example.com',
      PUBLIC_RATE_LIMIT_MAX: '30',
      PUBLIC_RATE_LIMIT_WINDOW_SECONDS: '10',
      TRUST_PROXY: 'true',
    });
    expect(custom.corsOrigins).toEqual(
      new Set(['https://a.example.com', 'https://b.example.com']),
    );
    expect(custom.rateLimitMax).toBe(30);
    expect(custom.rateLimitWindowMs).toBe(10_000);
    expect(custom.trustProxy).toBe(true);
    expect(() => resolvePublicApiConfig({ PUBLIC_CORS_ORIGINS: '*' })).toThrow();
  });

  it('validates Telegram channel ids and bot token', () => {
    expect(parseTelegramChannelId('-1001234567890')).toBe(-1_001_234_567_890n);
    expect(() => parseTelegramChannelId('100123')).toThrow();
    expect(() => parseTelegramChannelId('abc')).toThrow();
    expect(resolveTelegramConfig({ TELEGRAM_BOT_TOKEN: ' 123:abc ' })).toEqual({
      botToken: '123:abc',
    });
    expect(() => resolveTelegramConfig({})).toThrow(/TELEGRAM_BOT_TOKEN/);
  });

  it('defaults the SQLite path', () => {
    expect(resolveDatabasePath({})).toBe('./data/koharu.sqlite');
    expect(resolveDatabasePath({ DATABASE_PATH: '/data/koharu.sqlite' })).toBe(
      '/data/koharu.sqlite',
    );
  });
});

describe('SQLite migrations', () => {
  it('creates the schema once and is idempotent afterwards', () => {
    const db = openDatabase(':memory:');
    expect(migrate(db)).toEqual({ from: 0, to: SCHEMA_VERSION });
    expect(migrate(db)).toEqual({ from: SCHEMA_VERSION, to: SCHEMA_VERSION });
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type IN ('table') ORDER BY name")
      .all() as Array<{ name: string }>;
    const names = tables.map((row) => row.name);
    for (const expected of [
      'channels',
      'message_media',
      'message_revisions',
      'message_revisions_fts',
      'messages',
      'meta',
      'telegram_updates',
      'comments',
      'message_reactions',
    ]) {
      expect(names).toContain(expected);
    }
    expect(SCHEMA_VERSION).toBe(2);
  });

  it('upgrades an existing v1 database in place and adds the v2 tables and column', () => {
    const db = openDatabase(':memory:');
    // Simulate a database created by the previous release (schema v1).
    db.exec(MIGRATIONS[0] as string);
    db.pragma('user_version = 1');
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO channels (id, telegram_chat_id, title, username, enabled, created_at, updated_at)
       VALUES ('ch1', '-1001234567890', 'Old Channel', 'old_channel', 1, ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO messages (id, channel_id, telegram_message_id, published_at, current_revision_number, created_at, updated_at)
       VALUES ('m1', 'ch1', '42', ?, 1, ?, ?)`,
    ).run(now, now, now);

    expect(migrate(db)).toEqual({ from: 1, to: 2 });
    expect(migrate(db)).toEqual({ from: 2, to: 2 });

    const channel = db
      .prepare('SELECT id, linked_chat_id AS linkedChatId FROM channels WHERE id = ?')
      .get('ch1') as { id: string; linkedChatId: string | null };
    expect(channel).toEqual({ id: 'ch1', linkedChatId: null });

    // Existing data survived and new tables accept rows.
    expect(
      (db.prepare('SELECT COUNT(*) AS count FROM messages').get() as { count: number }).count,
    ).toBe(1);
    db.prepare(
      `INSERT INTO message_reactions (message_id, position, type, emoji, total_count, updated_at)
       VALUES ('m1', 0, 'emoji', '💩', 1, ?)`,
    ).run(now);
    db.prepare(
      `INSERT INTO comments (id, channel_id, message_id, telegram_chat_id, telegram_message_id,
                             author_name, text, published_at, created_at, updated_at)
       VALUES ('c1', 'ch1', 'm1', '-100999', '501', 'Kemiao', 'hi', ?, ?, ?)`,
    ).run(now, now, now);
    const comment = db.prepare('SELECT author_name AS authorName FROM comments').get() as {
      authorName: string;
    };
    expect(comment.authorName).toBe('Kemiao');
  });
});
