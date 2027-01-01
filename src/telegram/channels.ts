import { randomUUID } from 'node:crypto';
import type { Db } from '../db/database.js';
import { bindTelegramBot } from '../db/meta.js';
import { type TelegramApi, telegramIdAsNumber } from './api.js';

export interface ChannelListItem {
  createdAt: string;
  enabled: boolean;
  id: string;
  lastMessageAt: string | null;
  messageCount: number;
  telegramChatId: string;
  title: string;
  updatedAt: string;
  username: string | null;
}

export interface ChannelIdentity {
  enabled: boolean;
  id: string;
  telegramChatId: string;
  title: string;
  username: string | null;
}

export function findChannelByChatId(db: Db, telegramChatId: string): ChannelIdentity | null {
  const row = db
    .prepare(
      `SELECT id, telegram_chat_id AS telegramChatId, title, username, enabled
       FROM channels WHERE telegram_chat_id = ?`,
    )
    .get(telegramChatId) as
    | { enabled: number; id: string; telegramChatId: string; title: string; username: string | null }
    | undefined;
  return row ? { ...row, enabled: row.enabled === 1 } : null;
}

export async function addChannel(
  db: Db,
  api: TelegramApi,
  telegramChatId: bigint,
): Promise<ChannelListItem> {
  const chatId = telegramChatId.toString();
  const existing = db
    .prepare('SELECT id FROM channels WHERE telegram_chat_id = ?')
    .get(chatId);
  if (existing) {
    throw new Error(`Channel ${chatId} already exists`);
  }

  const bot = await api.getMe();
  bindTelegramBot(db, BigInt(bot.id));

  const chat = await api.getChat(telegramIdAsNumber(telegramChatId));
  const now = new Date().toISOString();
  const id = randomUUID();
  db.prepare(
    `INSERT INTO channels (id, telegram_chat_id, title, username, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, 1, ?, ?)`,
  ).run(id, chatId, chat.title ?? '', chat.username ?? null, now, now);

  return {
    createdAt: now,
    enabled: true,
    id,
    lastMessageAt: null,
    messageCount: 0,
    telegramChatId: chatId,
    title: chat.title ?? '',
    updatedAt: now,
    username: chat.username ?? null,
  };
}

export function listChannels(db: Db): ChannelListItem[] {
  const rows = db
    .prepare(
      `SELECT c.id AS id,
              c.telegram_chat_id AS telegramChatId,
              c.title AS title,
              c.username AS username,
              c.enabled AS enabled,
              c.created_at AS createdAt,
              c.updated_at AS updatedAt,
              (SELECT COUNT(*) FROM messages m WHERE m.channel_id = c.id) AS messageCount,
              (SELECT MAX(m.published_at) FROM messages m WHERE m.channel_id = c.id) AS lastMessageAt
       FROM channels c
       ORDER BY c.title ASC, c.id ASC`,
    )
    .all() as Array<Omit<ChannelListItem, 'enabled'> & { enabled: number }>;
  return rows.map((row) => ({ ...row, enabled: row.enabled === 1 }));
}

export function setChannelEnabled(db: Db, telegramChatId: bigint, enabled: boolean): boolean {
  const info = db
    .prepare('UPDATE channels SET enabled = ?, updated_at = ? WHERE telegram_chat_id = ?')
    .run(enabled ? 1 : 0, new Date().toISOString(), telegramChatId.toString());
  return info.changes > 0;
}
