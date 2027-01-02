import type { Db } from '../db/database.js';
import type { NormalizedReaction } from '../telegram/reactions.js';

/**
 * Replaces all stored reactions of one message with the given list (which may
 * be empty: the reactions were removed). Runs inside the caller's transaction
 * when there is one (better-sqlite3 transactions are re-entrant via savepoints).
 */
export function replaceMessageReactions(
  db: Db,
  messageId: string,
  reactions: readonly NormalizedReaction[],
  updatedAt = new Date().toISOString(),
): void {
  db.prepare('DELETE FROM message_reactions WHERE message_id = ?').run(messageId);
  if (reactions.length === 0) {
    return;
  }
  const insert = db.prepare(
    `INSERT INTO message_reactions (message_id, position, type, emoji, custom_emoji_id, total_count, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  reactions.forEach((reaction, position) => {
    insert.run(
      messageId,
      position,
      reaction.type,
      reaction.emoji,
      reaction.customEmojiId,
      reaction.totalCount,
      updatedAt,
    );
  });
}
