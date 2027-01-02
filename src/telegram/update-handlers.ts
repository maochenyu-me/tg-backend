import { randomUUID } from 'node:crypto';
import type { Message, MessageReactionCountUpdated } from 'grammy/types';
import type { Db } from '../db/database.js';
import { replaceMessageReactions } from '../messages/reaction-store.js';
import { isAutomaticForward, parseDiscussionComment, parseDiscussionEdit } from './comments.js';
import { normalizeReactionCounts } from './reactions.js';

export type ReactionUpdateOutcome = 'applied' | 'message_missing';

/**
 * Handles `message_reaction_count`: replaces the stored reactions of the
 * channel post with the full reaction list from the update (empty list clears
 * them). Messages that are not archived are ignored.
 */
export function applyReactionCountUpdate(
  db: Db,
  channelId: string,
  update: MessageReactionCountUpdated,
  now = new Date(),
): ReactionUpdateOutcome {
  const message = db
    .prepare('SELECT id FROM messages WHERE channel_id = ? AND telegram_message_id = ?')
    .get(channelId, String(update.message_id)) as { id: string } | undefined;
  if (!message) {
    return 'message_missing';
  }
  const reactions = normalizeReactionCounts(update.reactions ?? []);
  const updatedAt = Number.isFinite(update.date)
    ? new Date(update.date * 1_000).toISOString()
    : now.toISOString();
  replaceMessageReactions(db, message.id, reactions, updatedAt);
  return 'applied';
}

export type DiscussionMessageOutcome =
  | 'auto_forward'
  | 'ignored'
  | 'root_missing'
  | 'stored'
  | 'updated';

/**
 * Handles a `message` from the channel's linked discussion group:
 * attributes it to a channel post (direct reply to the auto-forwarded post,
 * or reply to a known comment) and stores it in `comments`.
 */
export function applyDiscussionMessage(
  db: Db,
  channelId: string,
  message: Message,
  now = new Date(),
): DiscussionMessageOutcome {
  if (isAutomaticForward(message)) {
    return 'auto_forward';
  }
  const parsed = parseDiscussionComment(message);
  if (!parsed) {
    return 'ignored';
  }

  let targetMessageId: string;
  let replyToCommentId: string | null = null;
  if (parsed.replyTo.kind === 'automatic_forward') {
    const root = db
      .prepare('SELECT id FROM messages WHERE channel_id = ? AND telegram_message_id = ?')
      .get(channelId, parsed.replyTo.telegramMessageId) as { id: string } | undefined;
    if (!root) {
      return 'root_missing';
    }
    targetMessageId = root.id;
  } else {
    const parent = db
      .prepare(
        `SELECT id, message_id AS messageId FROM comments
         WHERE telegram_chat_id = ? AND telegram_message_id = ?`,
      )
      .get(parsed.chatId, parsed.replyTo.telegramMessageId) as
      | { id: string; messageId: string }
      | undefined;
    if (!parent) {
      return 'root_missing';
    }
    targetMessageId = parent.messageId;
    replyToCommentId = parent.id;
  }

  const nowIso = now.toISOString();
  const existing = db
    .prepare('SELECT id FROM comments WHERE telegram_chat_id = ? AND telegram_message_id = ?')
    .get(parsed.chatId, parsed.telegramMessageId) as { id: string } | undefined;
  if (existing) {
    db.prepare(
      `UPDATE comments
       SET author_user_id = ?, author_name = ?, author_username = ?, text = ?,
           entities_json = ?, edited_at = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      parsed.authorUserId,
      parsed.authorName,
      parsed.authorUsername,
      parsed.text,
      JSON.stringify(parsed.entities),
      parsed.editedAt,
      nowIso,
      existing.id,
    );
    return 'updated';
  }

  db.prepare(
    `INSERT INTO comments (
       id, channel_id, message_id, telegram_chat_id, telegram_message_id, reply_to_comment_id,
       author_user_id, author_name, author_username, text, entities_json,
       published_at, edited_at, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    randomUUID(),
    channelId,
    targetMessageId,
    parsed.chatId,
    parsed.telegramMessageId,
    replyToCommentId,
    parsed.authorUserId,
    parsed.authorName,
    parsed.authorUsername,
    parsed.text,
    JSON.stringify(parsed.entities),
    parsed.publishedAt,
    parsed.editedAt,
    nowIso,
    nowIso,
  );
  return 'stored';
}

export type DiscussionEditOutcome = 'not_found' | 'updated';

/** Handles `edited_message` from the discussion group: updates stored comments. */
export function applyDiscussionEdit(
  db: Db,
  message: Message,
  now = new Date(),
): DiscussionEditOutcome {
  const edit = parseDiscussionEdit(message);
  const info = db
    .prepare(
      `UPDATE comments
       SET text = ?, entities_json = ?, edited_at = ?, updated_at = ?
       WHERE telegram_chat_id = ? AND telegram_message_id = ?`,
    )
    .run(
      edit.text,
      JSON.stringify(edit.entities),
      edit.editedAt,
      now.toISOString(),
      edit.chatId,
      edit.telegramMessageId,
    );
  return info.changes > 0 ? 'updated' : 'not_found';
}
