import { describe, expect, it } from 'vitest';
import { replaceMessageReactions } from '../src/messages/reaction-store.js';
import {
  backfillReactions,
  parseReactionCountText,
  parseTelegramWebPosts,
} from '../src/telegram/reactions-backfill.js';
import { channelPostFixture } from './fixtures/telegram.js';
import { createTestContext, ingestUpdate, TEST_CHANNEL_ID } from './helpers.js';

function reactionSpan(emoji: string, count: string): string {
  return `<span class="tgme_reaction"><i class="emoji" style="background-image:url('//telegram.org/img/emoji/40/F09F92A9.png')"><b>${emoji}</b></i>${count}</span>`;
}

function customReactionSpan(emojiId: string, count: string): string {
  return `<span class="tgme_reaction"><tg-emoji emoji-id="${emojiId}"><i class="emoji"><b>🐱</b></i></tg-emoji>${count}</span>`;
}

function paidReactionSpan(count: string): string {
  return `<span class="tgme_reaction tgme_reaction_paid"><i class="emoji"><b>⭐</b></i>${count}</span>`;
}

function postChunk(
  username: string,
  messageId: number,
  options: { reactions?: string[]; text?: string } = {},
): string {
  const reactions =
    options.reactions && options.reactions.length > 0
      ? `<div class="tgme_widget_message_reactions js-message_reactions">${options.reactions.join('')}</div>`
      : '';
  return [
    '<div class="tgme_widget_message_wrap js-widget_message_wrap">',
    `<div class="tgme_widget_message text_not_supported_wrap js-widget_message" data-post="${username}/${messageId}" data-view="abc">`,
    `<div class="tgme_widget_message_text js-message_text" dir="auto">${options.text ?? `post ${messageId}`}</div>`,
    reactions,
    '<div class="tgme_widget_message_footer compact js-message_footer"><div class="tgme_widget_message_info short js-message_info"></div></div>',
    '</div>',
    '</div>',
  ].join('');
}

function page(username: string, posts: Array<{ id: number; reactions?: string[] }>): string {
  return `<!DOCTYPE html><html><body>${posts
    .map((post) => postChunk(username, post.id, { reactions: post.reactions ?? [] }))
    .join('')}</body></html>`;
}

describe('t.me page reaction parser', () => {
  it('parses emoji, custom emoji, paid and empty reaction blocks', () => {
    const html = page('koharu_test', [
      { id: 30, reactions: [reactionSpan('💩', '1')] },
      { id: 31 },
      {
        id: 32,
        reactions: [customReactionSpan('5368324170671202286', '3'), paidReactionSpan('2')],
      },
      { id: 33, reactions: [reactionSpan('❤️', '1.2K')] },
    ]);
    expect(parseTelegramWebPosts(html)).toEqual([
      {
        reactions: [{ customEmojiId: null, emoji: '💩', totalCount: 1, type: 'emoji' }],
        telegramMessageId: '30',
      },
      { reactions: [], telegramMessageId: '31' },
      {
        reactions: [
          {
            customEmojiId: '5368324170671202286',
            emoji: null,
            totalCount: 3,
            type: 'custom_emoji',
          },
          { customEmojiId: null, emoji: null, totalCount: 2, type: 'paid' },
        ],
        telegramMessageId: '32',
      },
      {
        reactions: [{ customEmojiId: null, emoji: '❤️', totalCount: 1200, type: 'emoji' }],
        telegramMessageId: '33',
      },
    ]);
  });

  it('parses single-post embed pages and ignores pages without posts', () => {
    const embed = postChunk('koharu_test', 20, { reactions: [reactionSpan('👍', '4')] });
    expect(parseTelegramWebPosts(embed)).toEqual([
      {
        reactions: [{ customEmojiId: null, emoji: '👍', totalCount: 4, type: 'emoji' }],
        telegramMessageId: '20',
      },
    ]);
    expect(parseTelegramWebPosts('<html><body>nothing here</body></html>')).toEqual([]);
    expect(parseTelegramWebPosts('')).toEqual([]);
  });

  it('parses reaction count text formats', () => {
    expect(parseReactionCountText('1')).toBe(1);
    expect(parseReactionCountText(' 12 ')).toBe(12);
    expect(parseReactionCountText('1.2K')).toBe(1200);
    expect(parseReactionCountText('2M')).toBe(2_000_000);
    expect(parseReactionCountText('1,234')).toBe(1234);
    expect(parseReactionCountText('')).toBeNull();
    expect(parseReactionCountText('abc')).toBeNull();
    expect(parseReactionCountText('0')).toBeNull();
  });
});

describe('reactions backfill', () => {
  function seedDb() {
    const context = createTestContext();
    const { db } = context;
    ingestUpdate(
      db,
      channelPostFixture({ date: 1_751_300_000, messageId: 32, text: 'post 32', updateId: 1 }),
    );
    ingestUpdate(
      db,
      channelPostFixture({
        date: 1_751_300_100,
        messageId: 33,
        updateId: 2,
        username: 'koharu_test',
      }),
    );
    ingestUpdate(
      db,
      channelPostFixture({ date: 1_751_300_200, messageId: 34, updateId: 3 }),
    );
    const idOf = (telegramMessageId: string) =>
      (
        db
          .prepare(
            'SELECT id FROM messages WHERE channel_id = ? AND telegram_message_id = ?',
          )
          .get(TEST_CHANNEL_ID, telegramMessageId) as { id: string }
      ).id;
    return { ...context, idOf };
  }

  function reactionsOf(db: ReturnType<typeof createTestContext>['db'], messageId: string) {
    return db
      .prepare(
        `SELECT position, type, emoji, custom_emoji_id AS customEmojiId,
                total_count AS totalCount
         FROM message_reactions WHERE message_id = ? ORDER BY position ASC`,
      )
      .all(messageId);
  }

  it('backfills reactions from t.me/s pages, stops at the oldest archived post and clears stale rows', async () => {
    const { db, idOf } = seedDb();
    // Stale reaction that the page says is gone.
    replaceMessageReactions(db, idOf('33'), [
      { customEmojiId: null, emoji: '😡', totalCount: 9, type: 'emoji' },
    ]);

    const requested: string[] = [];
    const fetchPage = async (url: string) => {
      requested.push(url);
      if (url === 'https://t.me/s/koharu_test') {
        return page('koharu_test', [
          { id: 32 },
          { id: 33 },
          { id: 34, reactions: [reactionSpan('🔥', '2')] },
        ]);
      }
      return null;
    };

    const summary = await backfillReactions(db, {
      fetchPage,
      sleep: async () => {},
      throttleMs: 0,
    });

    expect(requested).toEqual(['https://t.me/s/koharu_test']);
    expect(summary.skipped).toEqual([]);
    expect(summary.channels).toHaveLength(1);
    expect(summary.channels[0]).toMatchObject({
      error: null,
      messagesUnavailable: 0,
      messagesUpdated: 3,
      messagesWithReactions: 1,
      pagesFetched: 1,
      postsScanned: 3,
      requests: 1,
      telegramChatId: '-1001234567890',
      username: 'koharu_test',
    });
    expect(reactionsOf(db, idOf('34'))).toEqual([
      { customEmojiId: null, emoji: '🔥', position: 0, totalCount: 2, type: 'emoji' },
    ]);
    expect(reactionsOf(db, idOf('33'))).toEqual([]);
    expect(reactionsOf(db, idOf('32'))).toEqual([]);

    // Running again is idempotent.
    const again = await backfillReactions(db, {
      fetchPage,
      sleep: async () => {},
      throttleMs: 0,
    });
    expect(again.channels[0]).toMatchObject({ messagesUpdated: 3, messagesWithReactions: 1 });
    expect(reactionsOf(db, idOf('34'))).toHaveLength(1);
  });

  it('walks older pages with ?before= until it reaches the oldest archived post', async () => {
    const { db, idOf } = seedDb();
    const requested: string[] = [];
    const fetchPage = async (url: string) => {
      requested.push(url);
      if (url === 'https://t.me/s/koharu_test') {
        return page('koharu_test', [
          { id: 33, reactions: [reactionSpan('👍', '1')] },
          { id: 34, reactions: [reactionSpan('🔥', '2')] },
        ]);
      }
      if (url === 'https://t.me/s/koharu_test?before=33') {
        return page('koharu_test', [
          { id: 31 },
          { id: 32, reactions: [reactionSpan('💩', '1')] },
        ]);
      }
      return null;
    };

    const summary = await backfillReactions(db, {
      fetchPage,
      sleep: async () => {},
      throttleMs: 0,
    });
    expect(requested).toEqual([
      'https://t.me/s/koharu_test',
      'https://t.me/s/koharu_test?before=33',
    ]);
    expect(summary.channels[0]).toMatchObject({
      messagesUpdated: 3,
      messagesWithReactions: 3,
      pagesFetched: 2,
      requests: 2,
    });
    expect(reactionsOf(db, idOf('32'))).toEqual([
      { customEmojiId: null, emoji: '💩', position: 0, totalCount: 1, type: 'emoji' },
    ]);
  });

  it('falls back to single-post embed pages for archived posts not seen in the walk', async () => {
    const { db, idOf } = seedDb();
    ingestUpdate(
      db,
      channelPostFixture({ date: 1_751_200_000, messageId: 20, updateId: 9 }),
    );
    const requested: string[] = [];
    const fetchPage = async (url: string) => {
      requested.push(url);
      if (url === 'https://t.me/s/koharu_test') {
        return page('koharu_test', [{ id: 34, reactions: [reactionSpan('🔥', '2')] }]);
      }
      if (url === 'https://t.me/koharu_test/20?embed=1') {
        return postChunk('koharu_test', 20, { reactions: [reactionSpan('👍', '4')] });
      }
      return null;
    };

    const summary = await backfillReactions(db, {
      fetchPage,
      sleep: async () => {},
      throttleMs: 0,
    });
    expect(requested).toContain('https://t.me/koharu_test/20?embed=1');
    // 32 and 33 were never seen and embed pages return nothing.
    expect(summary.channels[0]).toMatchObject({
      messagesUnavailable: 2,
      messagesUpdated: 2,
      messagesWithReactions: 2,
    });
    expect(reactionsOf(db, idOf('20'))).toEqual([
      { customEmojiId: null, emoji: '👍', position: 0, totalCount: 4, type: 'emoji' },
    ]);
  });

  it('respects --channel filter, skips channels without username and reports missing filters', async () => {
    const { db } = seedDb();
    db.prepare('UPDATE channels SET username = NULL WHERE id = ?').run(TEST_CHANNEL_ID);
    let calls = 0;
    const fetchPage = async () => {
      calls += 1;
      return null;
    };

    const skipped = await backfillReactions(db, { fetchPage, sleep: async () => {} });
    expect(calls).toBe(0);
    expect(skipped.channels).toEqual([]);
    expect(skipped.skipped).toEqual([
      {
        reason: 'channel has no public username (t.me/s pages are not available)',
        telegramChatId: '-1001234567890',
      },
    ]);

    const missing = await backfillReactions(db, {
      channelFilter: '-1009999999999',
      fetchPage,
      sleep: async () => {},
    });
    expect(missing.channels).toEqual([]);
    expect(missing.skipped).toEqual([]);
    expect(calls).toBe(0);
  });

  it('survives page fetch failures without modifying anything', async () => {
    const { db, idOf } = seedDb();
    replaceMessageReactions(db, idOf('34'), [
      { customEmojiId: null, emoji: '🔥', totalCount: 1, type: 'emoji' },
    ]);
    const summary = await backfillReactions(db, {
      fetchPage: async () => null,
      log: () => {},
      sleep: async () => {},
    });
    expect(summary.channels[0]).toMatchObject({
      error: null,
      messagesUnavailable: 3,
      messagesUpdated: 0,
      pagesFetched: 0,
      // one page request plus one embed request per archived message
      requests: 4,
    });
    // Existing rows are left untouched when the page could not be fetched.
    expect(reactionsOf(db, idOf('34'))).toHaveLength(1);
  });
});
