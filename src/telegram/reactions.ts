import type { ReactionCount } from 'grammy/types';

export type ReactionKind = 'emoji' | 'custom_emoji' | 'paid';

export interface NormalizedReaction {
  customEmojiId: string | null;
  emoji: string | null;
  totalCount: number;
  type: ReactionKind;
}

const CUSTOM_EMOJI_ID_PATTERN = /^\d{1,32}$/u;

/**
 * Converts a Telegram `ReactionCount[]` list (from message_reaction_count
 * updates or parsed from t.me pages) into the shape stored in
 * `message_reactions`. Entries that cannot be represented are dropped.
 */
export function normalizeReactionCounts(reactions: readonly ReactionCount[]): NormalizedReaction[] {
  const result: NormalizedReaction[] = [];
  for (const entry of reactions) {
    if (!entry || typeof entry !== 'object' || !Number.isSafeInteger(entry.total_count)) {
      continue;
    }
    if (entry.total_count <= 0) {
      continue;
    }
    const type = entry.type;
    if (!type || typeof type !== 'object') {
      continue;
    }
    if (type.type === 'emoji') {
      if (typeof type.emoji !== 'string' || type.emoji.length === 0) {
        continue;
      }
      result.push({
        customEmojiId: null,
        emoji: type.emoji,
        totalCount: entry.total_count,
        type: 'emoji',
      });
    } else if (type.type === 'custom_emoji') {
      if (typeof type.custom_emoji_id !== 'string' || !CUSTOM_EMOJI_ID_PATTERN.test(type.custom_emoji_id)) {
        continue;
      }
      result.push({
        customEmojiId: type.custom_emoji_id,
        emoji: null,
        totalCount: entry.total_count,
        type: 'custom_emoji',
      });
    } else if (type.type === 'paid') {
      result.push({
        customEmojiId: null,
        emoji: null,
        totalCount: entry.total_count,
        type: 'paid',
      });
    }
  }
  return result;
}
