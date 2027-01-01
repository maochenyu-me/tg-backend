import { GrammyError } from 'grammy';
import type { Update } from 'grammy/types';
import { bindTelegramBot, getMeta, setMeta, TELEGRAM_UPDATE_OFFSET_KEY } from '../db/meta.js';
import type { Db } from '../db/database.js';
import { abortableSleep, safeErrorMessage } from '../util.js';
import type { TelegramApi, TelegramGetUpdatesOptions } from './api.js';
import { findChannelByChatId } from './channels.js';

export const TELEGRAM_POLLING_OPTIONS = {
  allowed_updates: ['channel_post', 'edited_channel_post'] as const,
  limit: 100,
  timeout: 30,
};

export function extractChannelChatId(update: Update): string | null {
  const message = update.channel_post ?? update.edited_channel_post;
  if (!message || message.chat.type !== 'channel') {
    return null;
  }
  return BigInt(message.chat.id).toString();
}

export function getUpdateOffset(db: Db): number | null {
  const value = getMeta(db, TELEGRAM_UPDATE_OFFSET_KEY);
  if (value === null) {
    return null;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export interface TelegramPollerOptions {
  api: TelegramApi;
  db: Db;
  log?: (message: string) => void;
  retryDelayMs?: (attempt: number) => number;
  signal: AbortSignal;
}

function defaultRetryDelay(attempt: number): number {
  const base = Math.min(30_000, 1_000 * 2 ** Math.min(attempt, 5));
  return Math.round(base * (0.8 + Math.random() * 0.4));
}

function shouldRetry(error: unknown): boolean {
  if (error instanceof GrammyError) {
    return error.error_code === 429 || error.error_code >= 500;
  }
  return true;
}

export class TelegramPoller {
  private botId: bigint | undefined;

  constructor(private readonly options: TelegramPollerOptions) {}

  /**
   * Calls getUpdates once and stores allowed channel updates together with the
   * next Bot-level offset in one SQLite transaction. Returns how many updates
   * were queued for ingestion.
   */
  async pollOnce(): Promise<number> {
    const { api, db, signal } = this.options;
    if (this.botId === undefined) {
      const bot = await api.getMe();
      this.botId = BigInt(bot.id);
      bindTelegramBot(db, this.botId);
    }

    const offset = getUpdateOffset(db);
    const request: TelegramGetUpdatesOptions =
      offset === null ? TELEGRAM_POLLING_OPTIONS : { ...TELEGRAM_POLLING_OPTIONS, offset };
    const updates = await api.getUpdates(request);
    return this.checkpointBatch(updates);
  }

  checkpointBatch(updates: readonly Update[]): number {
    const db = this.options.db;
    let queued = 0;
    let maxUpdateId: bigint | null = null;
    const now = new Date().toISOString();

    db.transaction(() => {
      const insertUpdate = db.prepare(
        `INSERT OR IGNORE INTO telegram_updates (update_id, channel_id, payload, status, received_at)
         VALUES (?, ?, ?, 'pending', ?)`,
      );
      for (const update of updates) {
        const updateId = BigInt(update.update_id);
        if (maxUpdateId === null || updateId > maxUpdateId) {
          maxUpdateId = updateId;
        }
        const chatId = extractChannelChatId(update);
        if (chatId === null) {
          continue;
        }
        const channel = findChannelByChatId(db, chatId);
        if (!channel || !channel.enabled) {
          continue;
        }
        const info = insertUpdate.run(
          updateId.toString(),
          channel.id,
          JSON.stringify(update),
          now,
        );
        if (info.changes > 0) {
          queued += 1;
        }
      }
      if (maxUpdateId !== null) {
        setMeta(db, TELEGRAM_UPDATE_OFFSET_KEY, (maxUpdateId + 1n).toString());
      }
    })();

    return queued;
  }

  async run(): Promise<void> {
    const { signal, log } = this.options;
    let attempt = 0;
    while (!signal.aborted) {
      try {
        const queued = await this.pollOnce();
        attempt = 0;
        if (queued > 0) {
          log?.(`queued ${queued} Telegram update(s)`);
        }
      } catch (error) {
        if (signal.aborted) {
          return;
        }
        if (!shouldRetry(error)) {
          throw error;
        }
        attempt += 1;
        log?.(`Telegram getUpdates failed (attempt ${attempt}): ${safeErrorMessage(error)}`);
        const delay = (this.options.retryDelayMs ?? defaultRetryDelay)(attempt);
        try {
          await abortableSleep(delay, signal);
        } catch {
          return;
        }
      }
    }
  }
}
