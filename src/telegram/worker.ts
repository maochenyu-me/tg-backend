import type { Update } from 'grammy/types';
import type { Db } from '../db/database.js';
import { ingestChannelPost } from '../messages/ingest.js';
import { abortableSleep, safeErrorMessage } from '../util.js';
import { normalizeChannelUpdate } from './normalize.js';
import {
  applyDiscussionEdit,
  applyDiscussionMessage,
  applyReactionCountUpdate,
} from './update-handlers.js';

export const MAX_UPDATE_ATTEMPTS = 10;

export interface UpdateWorkerOptions {
  db: Db;
  log?: (message: string) => void;
  mediaEnabled: boolean;
}

export type UpdateProcessingResult = 'failed' | 'idle' | 'processed';

interface PendingUpdateRow {
  attempts: number;
  channelId: string;
  payload: string;
  updateId: string;
}

interface WorkerChannelRow {
  enabled: number;
  linkedChatId: string | null;
  telegramChatId: string;
}

/**
 * Processes the oldest pending update whose channel is not blocked and whose
 * retry delay has elapsed. Successful (or skipped) updates are removed.
 */
export function processNextUpdate(
  db: Db,
  options: Pick<UpdateWorkerOptions, 'log' | 'mediaEnabled'>,
): UpdateProcessingResult {
  const now = new Date().toISOString();
  const row = db
    .prepare(
      `SELECT u.update_id AS updateId, u.channel_id AS channelId, u.payload AS payload,
              u.attempts AS attempts
       FROM telegram_updates u
       WHERE u.status = 'pending'
         AND (u.next_attempt_at IS NULL OR u.next_attempt_at <= ?)
         AND NOT EXISTS (
           SELECT 1 FROM telegram_updates b
           WHERE b.status = 'blocked' AND b.channel_id = u.channel_id
         )
       ORDER BY CAST(u.update_id AS INTEGER) ASC
       LIMIT 1`,
    )
    .get(now) as PendingUpdateRow | undefined;

  if (!row) {
    return 'idle';
  }

  try {
    const update = JSON.parse(row.payload) as Update;
    const channel = db
      .prepare(
        'SELECT telegram_chat_id AS telegramChatId, linked_chat_id AS linkedChatId, enabled FROM channels WHERE id = ?',
      )
      .get(row.channelId) as WorkerChannelRow | undefined;
    if (!channel) {
      db.prepare('DELETE FROM telegram_updates WHERE update_id = ?').run(row.updateId);
      return 'processed';
    }
    const channelChatId = BigInt(channel.telegramChatId).toString();
    const log = options.log;

    db.transaction(() => {
      if (update.channel_post || update.edited_channel_post) {
        const post = normalizeChannelUpdate(update, BigInt(channel.telegramChatId));
        if (post) {
          ingestChannelPost(db, post, { mediaEnabled: options.mediaEnabled });
        }
      } else if (update.message_reaction_count) {
        const reactionUpdate = update.message_reaction_count;
        if (BigInt(reactionUpdate.chat.id).toString() === channelChatId) {
          const outcome = applyReactionCountUpdate(db, row.channelId, reactionUpdate);
          if (outcome === 'message_missing') {
            log?.(
              `reaction count for unknown post ${reactionUpdate.message_id} in channel ${channelChatId} ignored`,
            );
          }
        }
      } else if (update.message) {
        const message = update.message;
        if (
          channel.linkedChatId !== null &&
          BigInt(message.chat.id).toString() === channel.linkedChatId
        ) {
          const outcome = applyDiscussionMessage(db, row.channelId, message);
          if (outcome === 'root_missing' || outcome === 'ignored') {
            log?.(
              `discussion message ${message.message_id} in ${channel.linkedChatId} skipped (${outcome})`,
            );
          }
        }
      } else if (update.edited_message) {
        const message = update.edited_message;
        if (
          channel.linkedChatId !== null &&
          BigInt(message.chat.id).toString() === channel.linkedChatId
        ) {
          const outcome = applyDiscussionEdit(db, message);
          if (outcome === 'not_found') {
            // The original message might have been missed: try to store it like a new comment.
            const fallback = applyDiscussionMessage(db, row.channelId, message);
            if (fallback !== 'stored' && fallback !== 'updated') {
              log?.(`edited discussion message ${message.message_id} ignored (${fallback})`);
            }
          }
        }
      }
      db.prepare('DELETE FROM telegram_updates WHERE update_id = ?').run(row.updateId);
    })();
    return 'processed';
  } catch (error) {
    const attempts = row.attempts + 1;
    const message = safeErrorMessage(error);
    if (attempts >= MAX_UPDATE_ATTEMPTS) {
      db.prepare(
        `UPDATE telegram_updates
         SET status = 'blocked', attempts = ?, last_error = ?, next_attempt_at = NULL
         WHERE update_id = ?`,
      ).run(attempts, message, row.updateId);
    } else {
      const delay = Math.min(30_000, 500 * 2 ** (attempts - 1));
      const nextAttemptAt = new Date(Date.now() + delay).toISOString();
      db.prepare(
        `UPDATE telegram_updates
         SET attempts = ?, last_error = ?, next_attempt_at = ?
         WHERE update_id = ?`,
      ).run(attempts, message, nextAttemptAt, row.updateId);
    }
    options.log?.(`update ${row.updateId} failed (attempt ${attempts}): ${message}`);
    return 'failed';
  }
}

export class UpdateWorker {
  constructor(private readonly options: UpdateWorkerOptions) {}

  async run(signal: AbortSignal, idleDelayMs = 300): Promise<void> {
    while (!signal.aborted) {
      let result: UpdateProcessingResult = 'idle';
      try {
        result = processNextUpdate(this.options.db, this.options);
      } catch (error) {
        this.options.log?.(`update worker error: ${safeErrorMessage(error)}`);
      }
      if (result === 'idle') {
        try {
          await abortableSleep(idleDelayMs, signal);
        } catch {
          return;
        }
      }
    }
  }
}
