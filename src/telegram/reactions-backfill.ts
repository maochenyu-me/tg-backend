import type { Db } from '../db/database.js';
import { replaceMessageReactions } from '../messages/reaction-store.js';
import type { NormalizedReaction } from './reactions.js';

export interface WebPostReactions {
  reactions: NormalizedReaction[];
  telegramMessageId: string;
}

const POST_ANCHOR_PATTERN = /data-post="([^"/]+)\/(\d+)"/g;

/**
 * Parses a `t.me/s/<channel>` page (or a single-post `?embed=1` page) into
 * one entry per message with the reactions shown on it. Messages without a
 * reactions block get an empty list.
 */
export function parseTelegramWebPosts(html: string): WebPostReactions[] {
  const anchors = [...html.matchAll(POST_ANCHOR_PATTERN)];
  const posts: WebPostReactions[] = [];
  for (let index = 0; index < anchors.length; index += 1) {
    const match = anchors[index] as RegExpMatchArray;
    const start = match.index ?? 0;
    const next = anchors[index + 1];
    const end = next?.index ?? html.length;
    posts.push({
      reactions: parseReactionsChunk(html.slice(start, end)),
      telegramMessageId: match[2] as string,
    });
  }
  return posts;
}

/** Parses the count text shown next to a reaction ("1", "1.2K", "2M"). */
export function parseReactionCountText(text: string): number | null {
  const normalized = text.replaceAll(/[\s,]/g, '');
  const match = /^(\d+(?:\.\d+)?)([KkMm]?)$/u.exec(normalized);
  if (!match) {
    return null;
  }
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) {
    return null;
  }
  const suffix = match[2]?.toLowerCase();
  const multiplier = suffix === 'k' ? 1_000 : suffix === 'm' ? 1_000_000 : 1;
  return Math.max(1, Math.round(value * multiplier));
}

function parseReactionPiece(piece: string): NormalizedReaction | null {
  const closeIndex = piece.indexOf('</span>');
  const span = closeIndex >= 0 ? piece.slice(0, closeIndex) : piece;
  const tagEnd = span.indexOf('>');
  const openTag = tagEnd >= 0 ? span.slice(0, tagEnd) : span;
  const body = tagEnd >= 0 ? span.slice(tagEnd + 1) : '';
  const isPaid = /\btgme_reaction_paid\b/u.test(openTag);

  const withoutEmoji = body
    .replace(/<i\b[^>]*>[\s\S]*?<\/i>/gu, '')
    .replace(/<tg-emoji\b[^>]*>[\s\S]*?<\/tg-emoji>/gu, '');
  const count = parseReactionCountText(withoutEmoji.replace(/<[^>]*>/gu, '').trim());
  if (count === null) {
    return null;
  }

  if (isPaid) {
    return { customEmojiId: null, emoji: null, totalCount: count, type: 'paid' };
  }
  const customEmoji = /<tg-emoji\b[^>]*emoji-id="(\d{1,32})"/u.exec(body);
  if (customEmoji) {
    return {
      customEmojiId: customEmoji[1] as string,
      emoji: null,
      totalCount: count,
      type: 'custom_emoji',
    };
  }
  const bold = /<b>([^<]+)<\/b>/u.exec(body);
  const emoji = bold?.[1]?.trim();
  if (emoji) {
    return { customEmojiId: null, emoji, totalCount: count, type: 'emoji' };
  }
  return null;
}

function parseReactionsChunk(chunk: string): NormalizedReaction[] {
  const blockStart = chunk.indexOf('tgme_widget_message_reactions');
  if (blockStart < 0) {
    return [];
  }
  const footerIndex = chunk.indexOf('tgme_widget_message_footer', blockStart);
  const block = chunk.slice(blockStart, footerIndex < 0 ? undefined : footerIndex);

  const starts: number[] = [];
  const marker = 'class="tgme_reaction';
  let searchFrom = 0;
  for (;;) {
    const at = block.indexOf(marker, searchFrom);
    if (at < 0) {
      break;
    }
    starts.push(at);
    searchFrom = at + marker.length;
  }

  const reactions: NormalizedReaction[] = [];
  for (let index = 0; index < starts.length; index += 1) {
    const from = starts[index] as number;
    const to = index + 1 < starts.length ? (starts[index + 1] as number) : block.length;
    const reaction = parseReactionPiece(block.slice(from, to));
    if (reaction) {
      reactions.push(reaction);
    }
  }
  return reactions;
}

export interface ReactionsBackfillChannelResult {
  channelId: string;
  error: string | null;
  messagesUnavailable: number;
  messagesUpdated: number;
  messagesWithReactions: number;
  pagesFetched: number;
  postsScanned: number;
  requests: number;
  telegramChatId: string;
  title: string;
  username: string | null;
}

export interface ReactionsBackfillSummary {
  channels: ReactionsBackfillChannelResult[];
  skipped: Array<{ reason: string; telegramChatId: string }>;
}

export interface ReactionsBackfillOptions {
  channelFilter?: string;
  fetchPage?: (url: string) => Promise<string | null>;
  log?: (message: string) => void;
  maxEmbedFetches?: number;
  maxPages?: number;
  sleep?: (milliseconds: number) => Promise<void>;
  throttleMs?: number;
}

interface ChannelRow {
  id: string;
  telegramChatId: string;
  title: string;
  username: string | null;
}

interface MessageRow {
  id: string;
  telegramMessageId: string;
}

function defaultSleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

async function defaultFetchPage(url: string): Promise<string | null> {
  try {
    const response = await fetch(url, {
      headers: {
        accept: 'text/html,application/xhtml+xml',
        'user-agent': 'Mozilla/5.0 (compatible; koharu-suite reactions-backfill)',
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      return null;
    }
    return await response.text();
  } catch {
    return null;
  }
}

/**
 * Backfills `message_reactions` from the public `t.me/s/<channel>` pages
 * (walking older pages with `?before=`, falling back to single-post
 * `?embed=1` pages for messages the walk did not reach). Idempotent: each
 * covered message gets its full reaction list replaced.
 */
export async function backfillReactions(
  db: Db,
  options: ReactionsBackfillOptions = {},
): Promise<ReactionsBackfillSummary> {
  const fetchPage = options.fetchPage ?? defaultFetchPage;
  const sleep = options.sleep ?? defaultSleep;
  const throttleMs = options.throttleMs ?? 500;
  const maxPages = options.maxPages ?? 20;
  const maxEmbedFetches = options.maxEmbedFetches ?? 50;
  const filter = options.channelFilter?.trim() || null;
  const summary: ReactionsBackfillSummary = { channels: [], skipped: [] };

  const channels = db
    .prepare(
      `SELECT id, telegram_chat_id AS telegramChatId, title, username
       FROM channels ORDER BY title ASC, id ASC`,
    )
    .all() as ChannelRow[];

  for (const channel of channels) {
    if (filter !== null && channel.telegramChatId !== filter) {
      continue;
    }
    if (!channel.username) {
      summary.skipped.push({
        reason: 'channel has no public username (t.me/s pages are not available)',
        telegramChatId: channel.telegramChatId,
      });
      continue;
    }

    const result: ReactionsBackfillChannelResult = {
      channelId: channel.id,
      error: null,
      messagesUnavailable: 0,
      messagesUpdated: 0,
      messagesWithReactions: 0,
      pagesFetched: 0,
      postsScanned: 0,
      requests: 0,
      telegramChatId: channel.telegramChatId,
      title: channel.title,
      username: channel.username,
    };
    summary.channels.push(result);

    try {
      const messages = db
        .prepare(
          `SELECT id, telegram_message_id AS telegramMessageId FROM messages
           WHERE channel_id = ? ORDER BY CAST(telegram_message_id AS INTEGER) ASC`,
        )
        .all(channel.id) as MessageRow[];
      const numericIds = messages
        .map((message) => Number(message.telegramMessageId))
        .filter((value) => Number.isFinite(value));
      const minDbId = numericIds.length > 0 ? Math.min(...numericIds) : null;

      const seen = new Map<string, NormalizedReaction[]>();
      let before: number | null = null;
      let previousPageMin = Number.POSITIVE_INFINITY;

      for (let page = 0; page < maxPages; page += 1) {
        if (result.requests > 0) {
          await sleep(throttleMs);
        }
        const url =
          before === null
            ? `https://t.me/s/${channel.username}`
            : `https://t.me/s/${channel.username}?before=${before}`;
        result.requests += 1;
        const html = await fetchPage(url);
        if (html === null) {
          break;
        }
        result.pagesFetched += 1;
        const posts = parseTelegramWebPosts(html);
        if (posts.length === 0) {
          break;
        }
        result.postsScanned += posts.length;

        let newPosts = 0;
        let pageMin = Number.POSITIVE_INFINITY;
        for (const post of posts) {
          const numeric = Number(post.telegramMessageId);
          if (Number.isFinite(numeric)) {
            pageMin = Math.min(pageMin, numeric);
          }
          if (!seen.has(post.telegramMessageId)) {
            seen.set(post.telegramMessageId, post.reactions);
            newPosts += 1;
          }
        }
        if (newPosts === 0 || !Number.isFinite(pageMin)) {
          break;
        }
        if (minDbId !== null && pageMin <= minDbId) {
          break;
        }
        if (pageMin >= previousPageMin) {
          break;
        }
        previousPageMin = pageMin;
        before = pageMin;
      }

      const toApply: Array<{ messageId: string; reactions: NormalizedReaction[] }> = [];
      let embedFetches = 0;
      for (const message of messages) {
        let reactions = seen.get(message.telegramMessageId);
        if (reactions === undefined && embedFetches < maxEmbedFetches) {
          if (result.requests > 0) {
            await sleep(throttleMs);
          }
          embedFetches += 1;
          result.requests += 1;
          const html = await fetchPage(
            `https://t.me/${channel.username}/${message.telegramMessageId}?embed=1`,
          );
          if (html !== null) {
            const match = parseTelegramWebPosts(html).find(
              (post) => post.telegramMessageId === message.telegramMessageId,
            );
            reactions = match?.reactions;
          }
        }
        if (reactions === undefined) {
          result.messagesUnavailable += 1;
          continue;
        }
        toApply.push({ messageId: message.id, reactions });
        if (reactions.length > 0) {
          result.messagesWithReactions += 1;
        }
      }

      if (toApply.length > 0) {
        const now = new Date().toISOString();
        db.transaction(() => {
          for (const entry of toApply) {
            replaceMessageReactions(db, entry.messageId, entry.reactions, now);
          }
        })();
      }
      result.messagesUpdated = toApply.length;
      options.log?.(
        `channel ${channel.title} (@${channel.username}): ${result.messagesUpdated} message(s) updated, ${result.messagesWithReactions} with reactions, ${result.messagesUnavailable} unavailable, ${result.pagesFetched} page(s) fetched`,
      );
    } catch (error) {
      result.error = error instanceof Error ? error.message : String(error);
      options.log?.(`channel ${channel.title}: backfill failed: ${result.error}`);
    }
  }

  return summary;
}
