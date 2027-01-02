import { randomUUID } from 'node:crypto';
import type { Db } from '../db/database.js';
import { bindTelegramBot } from '../db/meta.js';
import { type TelegramApi, telegramIdAsNumber } from './api.js';

export interface ChannelListItem {
  createdAt: string;
  enabled: boolean;
  id: string;
  lastMessageAt: string | null;
  linkedChatId: string | null;
  messageCount: number;
  telegramChatId: string;
  title: string;
  updatedAt: string;
  username: string | null;
}

export interface ChannelIdentity {
  enabled: boolean;
  id: string;
  linkedChatId: string | null;
  telegramChatId: string;
  title: string;
  username: string | null;
}

export interface ChannelRefreshResult {
  changed: boolean;
  linkedChatId: string | null;
  telegramChatId: string;
  title: string;
  username: string | null;
}

interface ChannelRow {
  enabled: number;
  id: string;
  linkedChatId: string | null;
  telegramChatId: string;
  title: string;
  username: string | null;
}

const CHANNEL_IDENTITY_SELECT = `
  SELECT id, telegram_chat_id AS telegramChatId, title, username, enabled,
         linked_chat_id AS linkedChatId
  FROM channels`;

function toIdentity(row: ChannelRow | undefined): ChannelIdentity | null {
  return row ? { ...row, enabled: row.enabled === 1 } : null;
}

export function findChannelByChatId(db: Db, telegramChatId: string): ChannelIdentity | null {
  const row = db
    .prepare(`${CHANNEL_IDENTITY_SELECT} WHERE telegram_chat_id = ?`)
    .get(telegramChatId) as ChannelRow | undefined;
  return toIdentity(row);
}

export function findChannelByLinkedChatId(db: Db, linkedChatId: string): ChannelIdentity | null {
  const row = db
    .prepare(`${CHANNEL_IDENTITY_SELECT} WHERE linked_chat_id = ?`)
    .get(linkedChatId) as ChannelRow | undefined;
  return toIdentity(row);
}

function linkedChatIdFromChat(chat: { linked_chat_id?: number | undefined }): string | null {
  return typeof chat.linked_chat_id === 'number' ? BigInt(chat.linked_chat_id).toString() : null;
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
  const linkedChatId = linkedChatIdFromChat(chat);
  db.prepare(
    `INSERT INTO channels (id, telegram_chat_id, title, username, linked_chat_id, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
  ).run(id, chatId, chat.title ?? '', chat.username ?? null, linkedChatId, now, now);

  return {
    createdAt: now,
    enabled: true,
    id,
    lastMessageAt: null,
    linkedChatId,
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
              c.linked_chat_id AS linkedChatId,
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

/**
 * Re-reads channel metadata (title, username, linked discussion chat id) from
 * getChat and stores it. Returns null when the channel is not in the database.
 */
export async function refreshChannel(
  db: Db,
  api: TelegramApi,
  telegramChatId: bigint,
): Promise<ChannelRefreshResult | null> {
  const chatId = telegramChatId.toString();
  const row = db
    .prepare(
      'SELECT id, title, username, linked_chat_id AS linkedChatId FROM channels WHERE telegram_chat_id = ?',
    )
    .get(chatId) as
    | { id: string; linkedChatId: string | null; title: string; username: string | null }
    | undefined;
  if (!row) {
    return null;
  }

  const chat = await api.getChat(telegramIdAsNumber(telegramChatId));
  const title = chat.title ?? row.title;
  const username = chat.username ?? null;
  const linkedChatId = linkedChatIdFromChat(chat);
  const changed =
    title !== row.title || username !== row.username || linkedChatId !== row.linkedChatId;

  if (changed) {
    db.prepare(
      'UPDATE channels SET title = ?, username = ?, linked_chat_id = ?, updated_at = ? WHERE id = ?',
    ).run(title, username, linkedChatId, new Date().toISOString(), row.id);
  }

  return { changed, linkedChatId, telegramChatId: chatId, title, username };
}
