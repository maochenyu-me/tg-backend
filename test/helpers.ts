import type { Update } from 'grammy/types';
import { createApp } from '../src/app.js';
import type { PublicApiConfig } from '../src/config.js';
import { type Db, openDatabase } from '../src/db/database.js';
import { migrate } from '../src/db/migrations.js';
import type { EmojiReader } from '../src/media/emoji.js';
import type { PublicMediaReader } from '../src/media/reader.js';
import { ingestChannelPost } from '../src/messages/ingest.js';
import { SqliteMessageRepository } from '../src/messages/repository.js';
import { normalizeChannelUpdate } from '../src/telegram/normalize.js';

export const TEST_CHANNEL_CHAT_ID = -1_001_234_567_890n;
export const TEST_CHANNEL_CHAT_ID_TEXT = TEST_CHANNEL_CHAT_ID.toString();
export const TEST_CHANNEL_ID = '019bf894-2b6c-7b18-bd70-0ad6349a4af1';
export const TEST_CHANNEL_ID_B = '019bf894-2b6c-7b18-bd70-0ad6349a4af2';
export const TEST_DISCUSSION_CHAT_ID = -1_004_444_444_444n;
export const TEST_DISCUSSION_CHAT_ID_TEXT = TEST_DISCUSSION_CHAT_ID.toString();

export interface TestContextOptions {
  emoji?: EmojiReader | null;
  mediaEnabled?: boolean;
  mediaPublicBaseUrl?: string | null;
  publicApi?: Partial<PublicApiConfig>;
  media?: PublicMediaReader | null;
}

export function createTestContext(options: TestContextOptions = {}) {
  const db = openDatabase(':memory:');
  migrate(db);
  insertChannel(db, {
    id: TEST_CHANNEL_ID,
    telegramChatId: TEST_CHANNEL_CHAT_ID_TEXT,
    title: 'Koharu Test Channel',
    username: 'koharu_test',
  });
  const mediaEnabled = options.mediaEnabled ?? false;
  const repository = new SqliteMessageRepository(db, {
    mediaEnabled,
    mediaPublicBaseUrl: options.mediaPublicBaseUrl ?? null,
  });
  const publicApi: PublicApiConfig = {
    corsOrigins: options.publicApi?.corsOrigins ?? new Set<string>(),
    rateLimitMax: options.publicApi?.rateLimitMax ?? 120,
    rateLimitWindowMs: options.publicApi?.rateLimitWindowMs ?? 60_000,
    trustProxy: options.publicApi?.trustProxy ?? false,
  };
  const app = createApp({
    canonicalOrigin: 'https://api.example.com',
    discovery: repository,
    emoji: options.emoji ?? null,
    media: options.media ?? null,
    messages: repository,
    publicApi,
    publicClientAddress: () => '203.0.113.10',
    readiness: () => {
      db.prepare('SELECT 1 AS ok').get();
    },
    version: '1.0.0',
  });
  return { app, db, repository };
}

export function insertChannel(
  db: Db,
  channel: {
    enabled?: boolean;
    id: string;
    linkedChatId?: string | null;
    telegramChatId: string;
    title: string;
    username: string | null;
  },
): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO channels
       (id, telegram_chat_id, title, username, linked_chat_id, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    channel.id,
    channel.telegramChatId,
    channel.title,
    channel.username,
    channel.linkedChatId ?? null,
    channel.enabled === false ? 0 : 1,
    now,
    now,
  );
}

export function ingestUpdate(
  db: Db,
  update: Update,
  options: { mediaEnabled?: boolean; telegramChatId?: bigint } = {},
): ReturnType<typeof ingestChannelPost> {
  const post = normalizeChannelUpdate(update, options.telegramChatId ?? TEST_CHANNEL_CHAT_ID);
  if (!post) {
    throw new Error('Fixture update is not a channel post');
  }
  return ingestChannelPost(db, post, { mediaEnabled: options.mediaEnabled ?? false });
}

export async function readJson<T = Record<string, unknown>>(response: Response): Promise<T> {
  return (await response.json()) as T;
}
