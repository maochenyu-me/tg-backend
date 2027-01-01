import { describe, expect, it } from 'vitest';
import type { UserFromGetMe } from 'grammy/types';
import { getMeta, setMeta } from '../src/db/meta.js';
import { TelegramPoller } from '../src/telegram/poller.js';
import { processNextUpdate } from '../src/telegram/worker.js';
import type { TelegramApi, TelegramGetUpdatesOptions } from '../src/telegram/api.js';
import { channelPostFixture } from './fixtures/telegram.js';
import {
  createTestContext,
  insertChannel,
  TEST_CHANNEL_ID,
  TEST_CHANNEL_ID_B,
} from './helpers.js';

const botIdentity = (id: number, username: string) =>
  ({
    can_join_groups: false,
    can_read_all_group_messages: false,
    first_name: 'Test Bot',
    id,
    is_bot: true,
    supports_inline_queries: false,
    username,
  }) as unknown as UserFromGetMe;

function fakeApi(overrides: Partial<TelegramApi>): TelegramApi {
  return {
    downloadFile: async () => new Response('not found', { status: 404 }),
    getChat: async () => {
      throw new Error('getChat is not used in this test');
    },
    getChatMember: async () => {
      throw new Error('getChatMember is not used in this test');
    },
    getFile: async () => {
      throw new Error('getFile is not used in this test');
    },
    getMe: async () => botIdentity(777, 'test_bot'),
    getUpdates: async () => [],
    ...overrides,
  };
}

describe('Telegram poller checkpoint', () => {
  it('queues only updates from allowlisted enabled channels and advances the offset', () => {
    const { db } = createTestContext();
    insertChannel(db, {
      enabled: false,
      id: TEST_CHANNEL_ID_B,
      telegramChatId: '-1009876543211',
      title: 'Disabled Channel',
      username: 'disabled_channel',
    });
    const poller = new TelegramPoller({
      api: fakeApi({}),
      db,
      signal: new AbortController().signal,
    });

    const unknownChannel = channelPostFixture({ channelId: -100999999999, updateId: 11 });
    const queued = poller.checkpointBatch([
      channelPostFixture({ updateId: 10 }),
      unknownChannel,
      channelPostFixture({ channelId: -1009876543211, updateId: 12 }),
    ]);

    expect(queued).toBe(1);
    const rows = db
      .prepare('SELECT update_id AS updateId, channel_id AS channelId, status FROM telegram_updates')
      .all();
    expect(rows).toEqual([
      { channelId: TEST_CHANNEL_ID, status: 'pending', updateId: '10' },
    ]);
    expect(getMeta(db, 'telegram_update_offset')).toBe('13');
  });

  it('binds the bot identity on first poll and passes the stored offset afterwards', async () => {
    const { db } = createTestContext();
    const requests: TelegramGetUpdatesOptions[] = [];
    let call = 0;
    const api = fakeApi({
      getMe: async () => botIdentity(777, 'test_bot'),
      getUpdates: async (options) => {
        requests.push(options);
        call += 1;
        return call === 1 ? [channelPostFixture({ updateId: 5 }), channelPostFixture({ updateId: 8, messageId: 43 })] : [];
      },
    });
    const poller = new TelegramPoller({ api, db, signal: new AbortController().signal });

    expect(await poller.pollOnce()).toBe(2);
    expect(getMeta(db, 'telegram_bot_id')).toBe('777');
    expect(getMeta(db, 'telegram_update_offset')).toBe('9');
    expect(await poller.pollOnce()).toBe(0);
    expect(requests[0]?.offset).toBeUndefined();
    expect(requests[1]?.offset).toBe(9);
  });

  it('refuses to use a different bot for a bound database', async () => {
    const { db } = createTestContext();
    setMeta(db, 'telegram_bot_id', '888');
    const api = fakeApi({ getMe: async () => botIdentity(777, 'test_bot') });
    const poller = new TelegramPoller({ api, db, signal: new AbortController().signal });
    await expect(poller.pollOnce()).rejects.toThrow(/already bound/);
  });

  it('does not replace the bot binding when polling fails', async () => {
    const { db } = createTestContext();
    const api = fakeApi({
      getUpdates: async () => {
        throw new Error('network down');
      },
    });
    const poller = new TelegramPoller({ api, db, signal: new AbortController().signal });
    await expect(poller.pollOnce()).rejects.toThrow('network down');
    expect(getMeta(db, 'telegram_bot_id')).toBe('777');
  });
});

describe('pending update worker', () => {
  it('ingests queued updates and removes them', () => {
    const { db } = createTestContext();
    const poller = new TelegramPoller({
      api: fakeApi({}),
      db,
      signal: new AbortController().signal,
    });
    poller.checkpointBatch([channelPostFixture({ updateId: 100 })]);

    expect(processNextUpdate(db, { mediaEnabled: false })).toBe('processed');
    expect(processNextUpdate(db, { mediaEnabled: false })).toBe('idle');
    expect(
      (db.prepare('SELECT COUNT(*) AS count FROM telegram_updates').get() as { count: number })
        .count,
    ).toBe(0);
    const message = db
      .prepare('SELECT telegram_message_id AS telegramMessageId FROM messages')
      .get() as { telegramMessageId: string };
    expect(message.telegramMessageId).toBe('42');
  });

  it('blocks only the failing channel after ten attempts and resumes after skip', () => {
    const { db } = createTestContext();
    insertChannel(db, {
      id: TEST_CHANNEL_ID_B,
      telegramChatId: '-1009876543212',
      title: 'Second Channel',
      username: 'second_channel',
    });
    const now = new Date().toISOString();
    const insertUpdate = db.prepare(
      `INSERT INTO telegram_updates (update_id, channel_id, payload, status, received_at)
       VALUES (?, ?, ?, 'pending', ?)`,
    );
    insertUpdate.run('1', TEST_CHANNEL_ID, 'not-json', now);
    insertUpdate.run(
      '2',
      TEST_CHANNEL_ID_B,
      JSON.stringify(channelPostFixture({ channelId: -1009876543212, messageId: 5, updateId: 2 })),
      now,
    );

    for (let attempt = 1; attempt <= 10; attempt += 1) {
      db.prepare("UPDATE telegram_updates SET next_attempt_at = NULL WHERE update_id = '1'").run();
      expect(processNextUpdate(db, { mediaEnabled: false })).toBe('failed');
    }
    const blocked = db
      .prepare("SELECT status, attempts FROM telegram_updates WHERE update_id = '1'")
      .get() as { attempts: number; status: string };
    expect(blocked).toEqual({ attempts: 10, status: 'blocked' });

    // Another channel is not affected by the blocked update.
    expect(processNextUpdate(db, { mediaEnabled: false })).toBe('processed');

    // Later updates of the blocked channel wait until the blocked update is skipped.
    insertUpdate.run(
      '3',
      TEST_CHANNEL_ID,
      JSON.stringify(channelPostFixture({ messageId: 11, updateId: 3 })),
      now,
    );
    expect(processNextUpdate(db, { mediaEnabled: false })).toBe('idle');

    db.prepare("UPDATE telegram_updates SET status = 'skipped' WHERE update_id = '1'").run();
    expect(processNextUpdate(db, { mediaEnabled: false })).toBe('processed');
    const count = (
      db
        .prepare('SELECT COUNT(*) AS count FROM messages WHERE channel_id = ?')
        .get(TEST_CHANNEL_ID) as { count: number }
    ).count;
    expect(count).toBe(1);
  });
});
