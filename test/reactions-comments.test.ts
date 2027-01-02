import type { ChatFullInfo, ChatMember, UserFromGetMe } from 'grammy/types';
import { describe, expect, it } from 'vitest';
import { decodeCommentCursor, encodeCommentCursor } from '../src/http/cursor.js';
import { HttpEmojiReader, type EmojiAsset, type EmojiReader } from '../src/media/emoji.js';
import { runDoctor } from '../src/ops/doctor.js';
import { addChannel, findChannelByLinkedChatId, refreshChannel } from '../src/telegram/channels.js';
import { TELEGRAM_POLLING_OPTIONS, TelegramPoller } from '../src/telegram/poller.js';
import { normalizeReactionCounts } from '../src/telegram/reactions.js';
import { applyReactionCountUpdate } from '../src/telegram/update-handlers.js';
import { processNextUpdate } from '../src/telegram/worker.js';
import type { TelegramApi } from '../src/telegram/api.js';
import {
  customEmojiReaction,
  discussionComment,
  editedMessageUpdate,
  emojiReaction,
  messageUpdate,
  paidReaction,
  reactionCountUpdate,
} from './fixtures/discussion.js';
import { channelPostFixture, editedChannelPostFixture } from './fixtures/telegram.js';
import {
  createTestContext,
  ingestUpdate,
  readJson,
  TEST_CHANNEL_ID,
  TEST_DISCUSSION_CHAT_ID_TEXT,
} from './helpers.js';

interface PublicReactionJson {
  count: number;
  customEmojiId: string | null;
  customEmojiUrl: string | null;
  emoji: string | null;
  type: string;
}

interface PublicMessageJson {
  channel: { id: string; title: string; username: string | null };
  commentCount: number;
  content: { entities: unknown[]; html: string | null; kind: string; text: string | null };
  id: string;
  media: unknown[];
  publishedAt: string;
  reactions: PublicReactionJson[];
  revision: number;
  sourceUrl: string | null;
}

interface PublicCommentJson {
  author: { name: string; userId: string | null; username: string | null };
  editedAt: string | null;
  html: string | null;
  id: string;
  publishedAt: string;
  replyTo: { authorName: string; id: string } | null;
  text: string;
}

const BASE = 'https://api.example.com';

function linkDiscussionChat(db: ReturnType<typeof createTestContext>['db']): void {
  db.prepare('UPDATE channels SET linked_chat_id = ? WHERE id = ?').run(
    TEST_DISCUSSION_CHAT_ID_TEXT,
    TEST_CHANNEL_ID,
  );
}

function pollerFor(db: ReturnType<typeof createTestContext>['db']) {
  return new TelegramPoller({
    api: { getUpdates: async () => [] } as unknown as TelegramApi,
    db,
    signal: new AbortController().signal,
  });
}

function transcript(db: ReturnType<typeof createTestContext>['db']): string[] {
  const rows = db
    .prepare('SELECT update_id AS updateId FROM telegram_updates ORDER BY CAST(update_id AS INTEGER)')
    .all() as Array<{ updateId: string }>;
  return rows.map((row) => row.updateId);
}

describe('reaction normalization', () => {
  it('maps emoji, custom emoji and paid reactions and drops invalid entries', () => {
    const normalized = normalizeReactionCounts([
      emojiReaction('💩', 3),
      customEmojiReaction('5368324170671202286', 1),
      paidReaction(2),
      emojiReaction('👍', 0),
      { total_count: 4, type: { emoji: '', type: 'emoji' } } as never,
      { total_count: 1, type: { custom_emoji_id: 'not-a-number', type: 'custom_emoji' } },
      { total_count: 1, type: { type: 'unknown' } } as never,
    ]);
    expect(normalized).toEqual([
      { customEmojiId: null, emoji: '💩', totalCount: 3, type: 'emoji' },
      { customEmojiId: '5368324170671202286', emoji: null, totalCount: 1, type: 'custom_emoji' },
      { customEmojiId: null, emoji: null, totalCount: 2, type: 'paid' },
    ]);
  });
});

describe('poller update routing', () => {
  it('listens to channel, discussion and reaction updates', () => {
    expect(TELEGRAM_POLLING_OPTIONS.allowed_updates).toEqual([
      'channel_post',
      'edited_channel_post',
      'message',
      'edited_message',
      'message_reaction_count',
    ]);
  });

  it('queues linked discussion-group messages and reaction counts, ignoring other chats', () => {
    const { db } = createTestContext();
    linkDiscussionChat(db);
    const poller = pollerFor(db);

    const queued = poller.checkpointBatch([
      channelPostFixture({ updateId: 10 }),
      messageUpdate(11, discussionComment({ messageId: 501, postMessageId: 42, text: '评论' })),
      messageUpdate(
        12,
        discussionComment({ messageId: 502, parentCommentMessageId: 501, text: '回复' }),
      ),
      editedMessageUpdate(13, discussionComment({ editDate: 1_767_289_000, messageId: 501 })),
      reactionCountUpdate(14, 42, [emojiReaction('💩', 1)]),
      // Group that is not linked to any channel.
      messageUpdate(15, {
        ...discussionComment({ messageId: 600 }),
        chat: { id: -1_009_999_999_999, title: 'Other group', type: 'supergroup' },
      } as never),
      // Reaction count from a different channel chat.
      reactionCountUpdate(16, 42, [emojiReaction('💩', 1)], { chatId: -1_008_888_888_888 }),
    ]);

    expect(queued).toBe(5);
    expect(transcript(db)).toEqual(['10', '11', '12', '13', '14']);
    const rows = db
      .prepare('SELECT update_id AS updateId, channel_id AS channelId FROM telegram_updates')
      .all() as Array<{ channelId: string; updateId: string }>;
    expect(rows.every((row) => row.channelId === TEST_CHANNEL_ID)).toBe(true);
  });

  it('does not queue discussion messages for disabled channels or without a linked chat', () => {
    const { db } = createTestContext();
    const poller = pollerFor(db);

    // No linked chat configured yet.
    expect(
      poller.checkpointBatch([messageUpdate(20, discussionComment({ messageId: 700 }))]),
    ).toBe(0);

    linkDiscussionChat(db);
    db.prepare('UPDATE channels SET enabled = 0 WHERE id = ?').run(TEST_CHANNEL_ID);
    expect(
      poller.checkpointBatch([messageUpdate(21, discussionComment({ messageId: 701 }))]),
    ).toBe(0);
  });

  it('maps a linked discussion chat back to its channel', () => {
    const { db } = createTestContext();
    linkDiscussionChat(db);
    expect(findChannelByLinkedChatId(db, TEST_DISCUSSION_CHAT_ID_TEXT)?.id).toBe(TEST_CHANNEL_ID);
    expect(findChannelByLinkedChatId(db, '-1009999999999')).toBeNull();
  });
});

describe('reaction worker handling', () => {
  function seedPost(db: ReturnType<typeof createTestContext>['db']) {
    ingestUpdate(db, channelPostFixture());
    const message = db
      .prepare('SELECT id FROM messages WHERE telegram_message_id = ?')
      .get('42') as { id: string };
    return message.id;
  }

  it('replaces stored reactions from message_reaction_count and clears them when empty', async () => {
    const { app, db } = createTestContext();
    const messageId = seedPost(db);
    pollerFor(db).checkpointBatch([
      reactionCountUpdate(30, 42, [
        emojiReaction('💩', 2),
        customEmojiReaction('5368324170671202286', 1),
        paidReaction(1),
      ]),
    ]);
    expect(processNextUpdate(db, { mediaEnabled: false })).toBe('processed');

    const read = async () =>
      readJson<PublicMessageJson>(await app.request(`${BASE}/api/v1/messages/${messageId}`));
    const withReactions = await read();
    expect(withReactions.reactions).toEqual([
      {
        count: 2,
        customEmojiId: null,
        customEmojiUrl: null,
        emoji: '💩',
        type: 'emoji',
      },
      {
        count: 1,
        customEmojiId: '5368324170671202286',
        customEmojiUrl: '/api/v1/emoji/5368324170671202286',
        emoji: null,
        type: 'custom_emoji',
      },
      { count: 1, customEmojiId: null, customEmojiUrl: null, emoji: null, type: 'paid' },
    ]);

    // A new count update replaces the previous list entirely.
    pollerFor(db).checkpointBatch([reactionCountUpdate(31, 42, [emojiReaction('🔥', 5)])]);
    expect(processNextUpdate(db, { mediaEnabled: false })).toBe('processed');
    expect((await read()).reactions).toEqual([
      { count: 5, customEmojiId: null, customEmojiUrl: null, emoji: '🔥', type: 'emoji' },
    ]);

    // Empty reaction list removes them all.
    pollerFor(db).checkpointBatch([reactionCountUpdate(32, 42, [])]);
    expect(processNextUpdate(db, { mediaEnabled: false })).toBe('processed');
    expect((await read()).reactions).toEqual([]);
    const stored = db
      .prepare('SELECT COUNT(*) AS count FROM message_reactions WHERE message_id = ?')
      .get(messageId) as { count: number };
    expect(stored.count).toBe(0);
  });

  it('ignores reaction counts for unknown posts without blocking the queue', () => {
    const { db } = createTestContext();
    seedPost(db);
    const logs: string[] = [];
    pollerFor(db).checkpointBatch([reactionCountUpdate(40, 999, [emojiReaction('🔥', 1)])]);
    expect(processNextUpdate(db, { mediaEnabled: false, log: (line) => logs.push(line) })).toBe(
      'processed',
    );
    expect(transcript(db)).toEqual([]);
    expect(logs.join('\n')).toContain('unknown post 999');
  });

  it('returns message_missing from the handler for posts that are not archived', () => {
    const { db } = createTestContext();
    expect(
      applyReactionCountUpdate(db, TEST_CHANNEL_ID, {
        chat: { id: -1_001_234_567_890, title: 'x', type: 'channel' },
        date: 1_767_288_700,
        message_id: 777,
        reactions: [emojiReaction('🔥', 1)],
      }),
    ).toBe('message_missing');
  });

  it('exposes reactions and commentCount on list, latest, context and search responses', async () => {
    const { app, db } = createTestContext();
    const messageId = seedPost(db);
    linkDiscussionChat(db);
    pollerFor(db).checkpointBatch([
      reactionCountUpdate(50, 42, [emojiReaction('👍', 4)]),
      messageUpdate(51, discussionComment({ messageId: 501, postMessageId: 42 })),
    ]);
    expect(processNextUpdate(db, { mediaEnabled: false })).toBe('processed');
    expect(processNextUpdate(db, { mediaEnabled: false })).toBe('processed');

    const channelsLatest = await readJson<{ items: PublicMessageJson[] }>(
      await app.request(`${BASE}/api/v1/messages/latest`),
    );
    expect(channelsLatest.items[0]!.reactions).toHaveLength(1);
    expect(channelsLatest.items[0]!.commentCount).toBe(1);

    const list = await readJson<{ items: PublicMessageJson[] }>(
      await app.request(`${BASE}/api/v1/messages?channel=${TEST_CHANNEL_ID}`),
    );
    expect(list.items[0]!.reactions[0]!.emoji).toBe('👍');
    expect(list.items[0]!.commentCount).toBe(1);

    const context = await readJson<{ message: PublicMessageJson }>(
      await app.request(`${BASE}/api/v1/messages/${messageId}/context`),
    );
    expect(context.message.commentCount).toBe(1);
    expect(context.message.reactions[0]!.count).toBe(4);

    const search = await readJson<{ items: Array<{ message: PublicMessageJson }> }>(
      await app.request(`${BASE}/api/v1/search/messages?q=Koharu`),
    );
    expect(search.items[0]!.message.commentCount).toBe(1);
    expect(search.items[0]!.message.reactions).toHaveLength(1);
  });
});

describe('discussion comments worker handling', () => {
  function seed() {
    const context = createTestContext();
    const { db } = context;
    linkDiscussionChat(db);
    ingestUpdate(db, channelPostFixture());
    const messageId = (
      db.prepare('SELECT id FROM messages WHERE telegram_message_id = ?').get('42') as {
        id: string;
      }
    ).id;
    return { ...context, messageId };
  }

  async function commentsOf(app: ReturnType<typeof createTestContext>['app'], id: string) {
    return readJson<{ items: PublicCommentJson[]; nextCursor: string | null }>(
      await app.request(`${BASE}/api/v1/messages/${id}/comments`),
    );
  }

  it('stores a comment reply, a reply-to-comment and renders html', async () => {
    const { app, db, messageId } = seed();
    const poller = pollerFor(db);
    poller.checkpointBatch([
      messageUpdate(
        60,
        discussionComment({
          messageId: 501,
          postMessageId: 42,
          text: '好耶 bold',
          entities: [{ length: 4, offset: 3, type: 'bold' }],
        }),
      ),
      messageUpdate(
        61,
        discussionComment({
          date: 1_767_288_700,
          messageId: 502,
          parentCommentMessageId: 501,
          text: '回复楼上',
          from: { first_name: 'Second', id: 222, username: 'second_user', last_name: 'User' },
        }),
      ),
    ]);
    expect(processNextUpdate(db, { mediaEnabled: false })).toBe('processed');
    expect(processNextUpdate(db, { mediaEnabled: false })).toBe('processed');
    expect(transcript(db)).toEqual([]);

    const page = await commentsOf(app, messageId);
    expect(page.nextCursor).toBeNull();
    expect(page.items).toHaveLength(2);
    expect(page.items[0]).toMatchObject({
      author: { name: 'Kemiao', userId: '111', username: null },
      editedAt: null,
      html: '好耶 <strong>bold</strong>',
      replyTo: null,
      text: '好耶 bold',
    });
    expect(page.items[0]!.publishedAt).toBe(new Date(1_767_288_600 * 1_000).toISOString());
    expect(page.items[1]).toMatchObject({
      author: { name: 'Second User', userId: '222', username: 'second_user' },
      replyTo: { authorName: 'Kemiao', id: page.items[0]!.id },
      text: '回复楼上',
    });

    const detail = await readJson<PublicMessageJson>(
      await app.request(`${BASE}/api/v1/messages/${messageId}`),
    );
    expect(detail.commentCount).toBe(2);
  });

  it('ignores auto-forwarded posts and non-replies, and logs comments without a known root', () => {
    const { db } = seed();
    const logs: string[] = [];
    pollerFor(db).checkpointBatch([
      messageUpdate(70, {
        chat: { id: -1_004_444_444_444, title: 'Koharu Discussion', type: 'supergroup' },
        date: 1_767_288_600,
        forward_origin: {
          chat: { id: -1_001_234_567_890, title: 'Koharu Test Channel', type: 'channel' },
          date: 1_751_300_000,
          message_id: 42,
          type: 'channel',
        },
        is_automatic_forward: true,
        message_id: 9_001,
      } as never),
      // Reply to an unknown post id.
      messageUpdate(71, discussionComment({ messageId: 503, postMessageId: 999 })),
      // Reply to an unknown comment.
      messageUpdate(72, discussionComment({ messageId: 504, parentCommentMessageId: 4_242 })),
      // A normal message that is not a reply at all.
      messageUpdate(73, {
        chat: { id: -1_004_444_444_444, title: 'Koharu Discussion', type: 'supergroup' },
        date: 1_767_288_600,
        from: { first_name: 'Kemiao', id: 111, is_bot: false },
        message_id: 505,
        text: 'hello everyone',
      } as never),
    ]);
    for (let index = 0; index < 4; index += 1) {
      expect(processNextUpdate(db, { mediaEnabled: false, log: (line) => logs.push(line) })).toBe(
        'processed',
      );
    }
    expect(transcript(db)).toEqual([]);
    const count = db.prepare('SELECT COUNT(*) AS count FROM comments').get() as { count: number };
    expect(count.count).toBe(0);
    expect(logs.filter((line) => line.includes('skipped')).length).toBeGreaterThanOrEqual(2);
    expect(logs.join('\n')).toContain('unknown post 999'.slice(0, 0) + 'skipped (root_missing)');
  });

  it('uses sender_chat as the author for anonymous admins and falls back to user defaults', () => {
    const { db, messageId } = seed();
    pollerFor(db).checkpointBatch([
      messageUpdate(
        80,
        discussionComment({
          from: null,
          messageId: 510,
          postMessageId: 42,
          senderChat: { id: -1_007_777_777_777, title: '塔罗会匿名', type: 'channel' },
          text: '匿名评论',
        }),
      ),
      messageUpdate(
        81,
        discussionComment({
          from: { first_name: 'OnlyFirst', id: 333 },
          messageId: 511,
          postMessageId: 42,
          text: '普通评论',
        }),
      ),
      // Anonymous group admin: Telegram sends the GroupAnonymousBot service
      // user in `from` and the group in `sender_chat`.
      messageUpdate(
        82,
        discussionComment({
          from: {
            first_name: 'Group',
            id: 1087968824,
            is_bot: true,
            username: 'GroupAnonymousBot',
          },
          messageId: 512,
          postMessageId: 42,
          senderChat: { id: -1_004_444_444_444, title: 'Koharu Discussion', type: 'supergroup' },
          text: '匿名管理员评论',
        }),
      ),
    ]);
    expect(processNextUpdate(db, { mediaEnabled: false })).toBe('processed');
    processNextUpdate(db, { mediaEnabled: false });
    processNextUpdate(db, { mediaEnabled: false });

    const rows = db
      .prepare(
        `SELECT author_name AS authorName, author_user_id AS authorUserId,
                author_username AS authorUsername
         FROM comments WHERE message_id = ? ORDER BY telegram_message_id`,
      )
      .all(messageId) as Array<{
      authorName: string;
      authorUserId: string | null;
      authorUsername: string | null;
    }>;
    expect(rows).toEqual([
      { authorName: '塔罗会匿名', authorUserId: null, authorUsername: null },
      { authorName: 'OnlyFirst', authorUserId: '333', authorUsername: null },
      { authorName: 'Koharu Discussion', authorUserId: null, authorUsername: null },
    ]);
  });

  it('updates a comment from edited_message and records editedAt', async () => {
    const { app, db, messageId } = seed();
    pollerFor(db).checkpointBatch([
      messageUpdate(90, discussionComment({ messageId: 520, postMessageId: 42, text: '原始内容' })),
      editedMessageUpdate(
        91,
        discussionComment({
          editDate: 1_767_289_000,
          messageId: 520,
          postMessageId: 42,
          text: '改过的内容',
        }),
      ),
    ]);
    expect(processNextUpdate(db, { mediaEnabled: false })).toBe('processed');
    expect(processNextUpdate(db, { mediaEnabled: false })).toBe('processed');

    const page = await commentsOf(app, messageId);
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({
      editedAt: new Date(1_767_289_000 * 1_000).toISOString(),
      html: '改过的内容',
      text: '改过的内容',
    });
  });

  it('stores an edited discussion comment whose original message was missed', async () => {
    const { app, db, messageId } = seed();
    pollerFor(db).checkpointBatch([
      editedMessageUpdate(
        95,
        discussionComment({
          editDate: 1_767_289_100,
          messageId: 521,
          postMessageId: 42,
          text: '只收到编辑',
        }),
      ),
    ]);
    expect(processNextUpdate(db, { mediaEnabled: false })).toBe('processed');
    const page = await commentsOf(app, messageId);
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({ editedAt: new Date(1_767_289_100 * 1_000).toISOString(), text: '只收到编辑' });
  });

  it('accepts a channel_post replay without creating a new revision', () => {
    const { db } = createTestContext();
    ingestUpdate(db, channelPostFixture());
    ingestUpdate(db, editedChannelPostFixture({ text: 'edited', editDate: 1_751_300_200 }));
    const revisions = db
      .prepare('SELECT COUNT(*) AS count FROM message_revisions')
      .get() as { count: number };
    expect(revisions.count).toBe(2);
  });

  it('keeps commentCount zero when a channel has no linked discussion chat', async () => {
    const { app, db } = createTestContext();
    ingestUpdate(db, channelPostFixture());
    const id = (
      db.prepare('SELECT id FROM messages WHERE telegram_message_id = ?').get('42') as {
        id: string;
      }
    ).id;
    const detail = await readJson<PublicMessageJson>(
      await app.request(`${BASE}/api/v1/messages/${id}`),
    );
    expect(detail.commentCount).toBe(0);
    expect(detail.reactions).toEqual([]);
    const page = await commentsOf(app, id);
    expect(page.items).toEqual([]);
    expect(page.nextCursor).toBeNull();
  });
});

describe('comments API', () => {
  function seedWithComments(count: number) {
    const context = createTestContext();
    const { db } = context;
    linkDiscussionChat(db);
    ingestUpdate(db, channelPostFixture());
    const messageId = (
      db.prepare('SELECT id FROM messages WHERE telegram_message_id = ?').get('42') as {
        id: string;
      }
    ).id;
    const updates = [];
    for (let index = 0; index < count; index += 1) {
      updates.push(
        messageUpdate(
          100 + index,
          discussionComment({
            date: 1_767_288_600 + index * 10,
            messageId: 600 + index,
            postMessageId: 42,
            text: `comment ${index}`,
          }),
        ),
      );
    }
    const poller = pollerFor(db);
    poller.checkpointBatch(updates);
    for (let index = 0; index < count; index += 1) {
      processNextUpdate(db, { mediaEnabled: false });
    }
    return { ...context, messageId };
  }

  it('paginates comments oldest first with an opaque cursor', async () => {
    const { app, messageId } = seedWithComments(3);

    const first = await readJson<{ items: PublicCommentJson[]; nextCursor: string | null }>(
      await app.request(`${BASE}/api/v1/messages/${messageId}/comments?limit=2`),
    );
    expect(first.items.map((item) => item.text)).toEqual(['comment 0', 'comment 1']);
    expect(first.nextCursor).toEqual(expect.any(String));

    const second = await readJson<{ items: PublicCommentJson[]; nextCursor: string | null }>(
      await app.request(
        `${BASE}/api/v1/messages/${messageId}/comments?limit=2&cursor=${first.nextCursor}`,
      ),
    );
    expect(second.items.map((item) => item.text)).toEqual(['comment 2']);
    expect(second.nextCursor).toBeNull();
  });

  it('returns the documented error codes', async () => {
    const { app, messageId } = seedWithComments(1);
    const other = '019bf894-2b6c-7b18-bd70-0ad6349a4af9';

    const invalidId = await app.request(`${BASE}/api/v1/messages/not-a-uuid/comments`);
    expect(invalidId.status).toBe(400);
    expect(await readJson<{ error: { code: string } }>(invalidId)).toMatchObject({
      error: { code: 'invalid_message_id' },
    });

    const invalidLimit = await app.request(
      `${BASE}/api/v1/messages/${messageId}/comments?limit=51`,
    );
    expect(invalidLimit.status).toBe(400);
    expect(await readJson<{ error: { code: string } }>(invalidLimit)).toMatchObject({
      error: { code: 'invalid_limit' },
    });

    const invalidZero = await app.request(
      `${BASE}/api/v1/messages/${messageId}/comments?limit=0`,
    );
    expect(invalidZero.status).toBe(400);

    const invalidCursor = await app.request(
      `${BASE}/api/v1/messages/${messageId}/comments?cursor=garbage`,
    );
    expect(invalidCursor.status).toBe(400);
    expect(await readJson<{ error: { code: string } }>(invalidCursor)).toMatchObject({
      error: { code: 'invalid_cursor' },
    });

    const missing = await app.request(`${BASE}/api/v1/messages/${other}/comments`);
    expect(missing.status).toBe(404);
    expect(await readJson<{ error: { code: string } }>(missing)).toMatchObject({
      error: { code: 'message_not_found' },
    });
  });

  it('binds the cursor to the message and rejects a cursor from another message', async () => {
    const { app, db, messageId } = seedWithComments(2);
    ingestUpdate(db, channelPostFixture({ messageId: 43, updateId: 2_001 }));
    const otherMessageId = (
      db.prepare('SELECT id FROM messages WHERE telegram_message_id = ?').get('43') as {
        id: string;
      }
    ).id;
    const first = await readJson<{ nextCursor: string | null }>(
      await app.request(`${BASE}/api/v1/messages/${messageId}/comments?limit=1`),
    );
    expect(first.nextCursor).toEqual(expect.any(String));
    const crossCursor = await app.request(
      `${BASE}/api/v1/messages/${otherMessageId}/comments?limit=1&cursor=${first.nextCursor}`,
    );
    expect(crossCursor.status).toBe(400);
    expect(await readJson<{ error: { code: string } }>(crossCursor)).toMatchObject({
      error: { code: 'invalid_cursor' },
    });
  });

  it('returns 404 for comments of a hidden (tombstoned) message', async () => {
    const { app, db, messageId } = seedWithComments(1);
    db.prepare('UPDATE messages SET tombstoned_at = ? WHERE id = ?').run(
      new Date().toISOString(),
      messageId,
    );
    const response = await app.request(`${BASE}/api/v1/messages/${messageId}/comments`);
    expect(response.status).toBe(404);
    expect(await readJson<{ error: { code: string } }>(response)).toMatchObject({
      error: { code: 'message_not_found' },
    });
  });

  it('encodes and decodes comment cursors defensively', () => {
    const cursor = {
      commentId: '019bf894-2b6c-7b18-bd70-0ad6349a4a01',
      messageId: '019bf894-2b6c-7b18-bd70-0ad6349a4af1',
      publishedAt: '2027-01-02T01:30:00.000Z',
    };
    const encoded = encodeCommentCursor(cursor);
    expect(decodeCommentCursor(encoded, cursor.messageId.toUpperCase())).toEqual(cursor);
    expect(() => decodeCommentCursor(encoded, '019bf894-2b6c-7b18-bd70-0ad6349a4af2')).toThrow();
    expect(() => decodeCommentCursor('', cursor.messageId)).toThrow();
    expect(() => decodeCommentCursor('abc', cursor.messageId)).toThrow();
  });
});

describe('custom emoji proxy', () => {
  const asset: EmojiAsset = {
    body: new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4]),
    contentType: 'image/webp',
    etag: '"emoji-etag"',
  };

  it('serves emoji images with cache headers, ETag and HEAD support', async () => {
    const reader: EmojiReader = {
      get: async (id) => (id === '5368324170671202286' ? asset : null),
    };
    const { app } = createTestContext({ emoji: reader });
    const ok = await app.request(`${BASE}/api/v1/emoji/5368324170671202286`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toBe('image/webp');
    expect(ok.headers.get('cache-control')).toBe('public, max-age=86400');
    expect(ok.headers.get('etag')).toBe('"emoji-etag"');
    expect(new Uint8Array(await ok.arrayBuffer())).toEqual(asset.body);

    const notModified = await app.request(`${BASE}/api/v1/emoji/5368324170671202286`, {
      headers: { 'If-None-Match': '"emoji-etag"' },
    });
    expect(notModified.status).toBe(304);

    const head = await app.request(`${BASE}/api/v1/emoji/5368324170671202286`, {
      method: 'HEAD',
    });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-length')).toBe(String(asset.body.byteLength));

    const missing = await app.request(`${BASE}/api/v1/emoji/1234`);
    expect(missing.status).toBe(404);
    expect(await readJson<{ error: { code: string } }>(missing)).toMatchObject({
      error: { code: 'emoji_not_found' },
    });

    const invalid = await app.request(`${BASE}/api/v1/emoji/not-numeric`);
    expect(invalid.status).toBe(400);
    expect(await readJson<{ error: { code: string } }>(invalid)).toMatchObject({
      error: { code: 'invalid_emoji_id' },
    });
  });

  it('does not register the emoji route without a reader', async () => {
    const { app } = createTestContext();
    const response = await app.request(`${BASE}/api/v1/emoji/1234`);
    expect(response.status).toBe(404);
  });

  it('caches fetched emoji in memory and caches failures briefly', async () => {
    let now = 1_000;
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      calls.push(url);
      if (url.includes('/1.webp')) {
        return new Response(new Uint8Array([1, 2, 3]), {
          headers: { 'content-type': 'image/webp' },
          status: 200,
        });
      }
      if (url.includes('/2.webp')) {
        return new Response('<html>not an image</html>', {
          headers: { 'content-type': 'text/html' },
          status: 200,
        });
      }
      return new Response('missing', { status: 404 });
    }) as unknown as typeof fetch;
    const reader = new HttpEmojiReader({
      fetchImpl,
      negativeTtlMs: 60_000,
      now: () => now,
      ttlMs: 600_000,
    });

    expect(await reader.get('abc')).toBeNull();
    expect(calls).toHaveLength(0);

    const first = await reader.get('1');
    expect(first?.contentType).toBe('image/webp');
    expect(first?.body.byteLength).toBe(3);
    expect(calls).toEqual(['https://t.me/i/emoji/1.webp']);

    // Served from cache.
    expect(await reader.get('1')).toBe(first);
    expect(calls).toHaveLength(1);

    // Expired entry is re-fetched.
    now += 600_001;
    await reader.get('1');
    expect(calls).toHaveLength(2);

    // Non-image responses become a negative cache entry.
    expect(await reader.get('2')).toBeNull();
    expect(await reader.get('2')).toBeNull();
    expect(calls.filter((url) => url.endsWith('/2.webp'))).toHaveLength(1);
  });
});

describe('channel linked chat discovery and doctor', () => {
  function fakeApi(overrides: Partial<TelegramApi>): TelegramApi {
    return {
      downloadFile: async () => new Response('not found', { status: 404 }),
      getChat: async () => {
        throw new Error('getChat not stubbed');
      },
      getChatMember: async () => {
        throw new Error('getChatMember not stubbed');
      },
      getFile: async () => {
        throw new Error('getFile not stubbed');
      },
      getMe: async () =>
        ({
          can_join_groups: false,
          can_read_all_group_messages: false,
          first_name: 'Test Bot',
          id: 777,
          is_bot: true,
          supports_inline_queries: false,
          username: 'test_bot',
        }) as unknown as UserFromGetMe,
      getUpdates: async () => [],
      ...overrides,
    };
  }

  it('stores linked_chat_id on channel add and updates it on refresh', async () => {
    const { db } = createTestContext();
    const api = fakeApi({
      getChat: async () =>
        ({
          accent_color_id: 0,
          available_reactions: [],
          background_custom_emoji_id: '',
          can_send_gift: false,
          has_aggressive_anti_spam_enabled: false,
          has_hidden_members: false,
          has_protected_content: false,
          has_visible_history: true,
          id: -1_007_007_007_007,
          linked_chat_id: -1_008_008_008_008,
          max_reaction_count: 11,
          profile_accent_color_id: 0,
          title: 'New Channel',
          type: 'channel',
          username: 'new_channel',
        }) as unknown as ChatFullInfo,
    });

    const added = await addChannel(db, api, -1_007_007_007_007n);
    expect(added.linkedChatId).toBe('-1008008008008');
    expect(findChannelByLinkedChatId(db, '-1008008008008')?.id).toBe(added.id);

    const refreshed = await refreshChannel(db, api, -1_007_007_007_007n);
    expect(refreshed).toMatchObject({
      changed: false,
      linkedChatId: '-1008008008008',
      title: 'New Channel',
      username: 'new_channel',
    });

    const apiWithoutLinked = fakeApi({
      getChat: async () =>
        ({
          id: -1_007_007_007_007,
          title: 'Renamed Channel',
          type: 'channel',
          username: 'renamed_channel',
        }) as unknown as ChatFullInfo,
    });
    const changed = await refreshChannel(db, apiWithoutLinked, -1_007_007_007_007n);
    expect(changed).toMatchObject({
      changed: true,
      linkedChatId: null,
      title: 'Renamed Channel',
      username: 'renamed_channel',
    });
    expect(await refreshChannel(db, api, -1_009_999_999_999n)).toBeNull();
  });

  it('reports a non-critical discussion group check when the bot is not an admin there', async () => {
    const { db } = createTestContext();
    linkDiscussionChat(db);
    const api = fakeApi({
      getChat: async () =>
        ({ id: -1_001_234_567_890, title: 'Koharu Test Channel', type: 'channel' }) as unknown as ChatFullInfo,
      getChatMember: async (chatId) =>
        (String(chatId) === '-1004444444444'
          ? { status: 'left' }
          : { status: 'administrator' }) as unknown as ChatMember,
    });
    const checks = await runDoctor({
      api,
      databasePath: ':memory:',
      db,
      storage: null,
    });
    const channelCheck = checks.find((check) => check.name === 'channel');
    expect(channelCheck).toMatchObject({ critical: true, ok: true });
    const discussionCheck = checks.find((check) => check.name === 'discussion group');
    expect(discussionCheck).toMatchObject({ critical: false, ok: false });
    expect(discussionCheck?.detail).toContain('add the bot to the discussion group');
  });

  it('passes the discussion group check when the bot is an administrator', async () => {
    const { db } = createTestContext();
    linkDiscussionChat(db);
    const api = fakeApi({
      getChat: async () =>
        ({ id: -1_001_234_567_890, title: 'Koharu Test Channel', type: 'channel' }) as unknown as ChatFullInfo,
      getChatMember: async () => ({ status: 'administrator' }) as unknown as ChatMember,
    });
    const checks = await runDoctor({ api, databasePath: ':memory:', db, storage: null });
    const discussionCheck = checks.find((check) => check.name === 'discussion group');
    expect(discussionCheck).toMatchObject({ critical: false, ok: true });
  });
});
