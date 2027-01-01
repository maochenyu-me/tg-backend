import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { PublicMediaReader } from '../src/media/reader.js';
import { S3PublicMediaReader } from '../src/media/reader.js';
import type { MediaStorage } from '../src/media/s3.js';
import { processNextMedia } from '../src/media/worker.js';
import type { TelegramApi } from '../src/telegram/api.js';
import { channelPostFixture, editedChannelPostFixture } from './fixtures/telegram.js';
import { createTestContext, ingestUpdate, readJson, TEST_CHANNEL_ID } from './helpers.js';

interface MediaRow {
  attempts: number;
  byte_length: number | null;
  cache_status: string;
  content_type: string | null;
  last_error: string | null;
  next_attempt_at: string | null;
  sha256: string | null;
  storage_key: string | null;
}

function fakeTelegramApi(overrides: Partial<TelegramApi>): TelegramApi {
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
    getMe: async () => {
      throw new Error('getMe is not used in this test');
    },
    getUpdates: async () => [],
    ...overrides,
  };
}

function fakeStorage(): {
  storage: MediaStorage;
  puts: Array<{ body: Uint8Array; contentType: string; key: string }>;
} {
  const puts: Array<{ body: Uint8Array; contentType: string; key: string }> = [];
  const storage = {
    check: async () => {},
    get: async () => {
      throw new Error('get is not used in this test');
    },
    objectKey: (sha256: string) => `koharu/media/${sha256}`,
    put: async (key: string, body: Uint8Array, contentType: string) => {
      puts.push({ body, contentType, key });
    },
  } as unknown as MediaStorage;
  return { puts, storage };
}

function readMediaRow(db: ReturnType<typeof createTestContext>['db']): MediaRow {
  return db
    .prepare(
      `SELECT attempts, byte_length, cache_status, content_type, last_error,
              next_attempt_at, sha256, storage_key
       FROM message_media LIMIT 1`,
    )
    .get() as MediaRow;
}

describe('media download worker', () => {
  it('downloads a pending photo, uploads it to S3 and marks it ready', async () => {
    const { db } = createTestContext({ mediaEnabled: true });
    ingestUpdate(db, channelPostFixture(), { mediaEnabled: true });
    const bytes = new Uint8Array([1, 2, 3, 4, 5]);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const { puts, storage } = fakeStorage();
    const api = fakeTelegramApi({
      downloadFile: async (filePath) => {
        expect(filePath).toBe('photos/file_1.jpg');
        return new Response(bytes, {
          headers: { 'content-type': 'image/jpeg' },
          status: 200,
        });
      },
      getFile: async () => ({
        file_id: 'large-file-id',
        file_path: 'photos/file_1.jpg',
        file_size: 5,
        file_unique_id: 'large-unique-id',
      }),
    });

    expect(await processNextMedia({ api, db, storage })).toBe('processed');
    const row = readMediaRow(db);
    expect(row.cache_status).toBe('ready');
    expect(row.sha256).toBe(sha256);
    expect(row.storage_key).toBe(`koharu/media/${sha256}`);
    expect(row.content_type).toBe('image/jpeg');
    expect(row.byte_length).toBe(5);
    expect(puts).toHaveLength(1);
    expect(puts[0]!.key).toBe(`koharu/media/${sha256}`);
    expect(puts[0]!.contentType).toBe('image/jpeg');
    expect(Array.from(puts[0]!.body)).toEqual([1, 2, 3, 4, 5]);
    expect(await processNextMedia({ api, db, storage })).toBe('idle');
  });

  it('marks media unavailable when Telegram returns no file path', async () => {
    const { db } = createTestContext({ mediaEnabled: true });
    ingestUpdate(db, channelPostFixture(), { mediaEnabled: true });
    const { storage } = fakeStorage();
    const api = fakeTelegramApi({
      getFile: async () => ({
        file_id: 'large-file-id',
        file_unique_id: 'large-unique-id',
      }),
    });

    expect(await processNextMedia({ api, db, storage })).toBe('failed');
    const row = readMediaRow(db);
    expect(row.cache_status).toBe('unavailable');
    expect(row.last_error).toContain('file path');
  });

  it('rejects files whose size announced by Telegram exceeds the limit', async () => {
    const { db } = createTestContext({ mediaEnabled: true });
    ingestUpdate(db, channelPostFixture(), { mediaEnabled: true });
    const { storage } = fakeStorage();
    let downloadCalled = false;
    const api = fakeTelegramApi({
      downloadFile: async () => {
        downloadCalled = true;
        return new Response('x');
      },
      getFile: async () => ({
        file_id: 'large-file-id',
        file_path: 'photos/huge.jpg',
        file_size: 25 * 1024 * 1024,
        file_unique_id: 'large-unique-id',
      }),
    });

    expect(await processNextMedia({ api, db, storage })).toBe('failed');
    expect(downloadCalled).toBe(false);
    const row = readMediaRow(db);
    expect(row.cache_status).toBe('unavailable');
    expect(row.last_error).toContain('size limit');
  });

  it('retries transient failures and gives up after three attempts', async () => {
    const { db } = createTestContext({ mediaEnabled: true });
    ingestUpdate(db, channelPostFixture(), { mediaEnabled: true });
    const { storage } = fakeStorage();
    const api = fakeTelegramApi({
      getFile: async () => {
        throw new Error('temporary outage');
      },
    });

    expect(await processNextMedia({ api, db, storage })).toBe('failed');
    let row = readMediaRow(db);
    expect(row.cache_status).toBe('pending');
    expect(row.attempts).toBe(1);
    expect(row.next_attempt_at).not.toBeNull();
    // The retry delay has not elapsed yet, so no work is picked up.
    expect(await processNextMedia({ api, db, storage })).toBe('idle');

    db.prepare('UPDATE message_media SET next_attempt_at = NULL').run();
    expect(await processNextMedia({ api, db, storage })).toBe('failed');
    row = readMediaRow(db);
    expect(row.cache_status).toBe('pending');
    expect(row.attempts).toBe(2);

    db.prepare('UPDATE message_media SET next_attempt_at = NULL').run();
    expect(await processNextMedia({ api, db, storage })).toBe('failed');
    row = readMediaRow(db);
    expect(row.cache_status).toBe('unavailable');
    expect(row.attempts).toBe(3);
    expect(row.last_error).toContain('temporary outage');
  });
});

describe('public media reader', () => {
  function setupReadyMedia() {
    const context = createTestContext({ mediaEnabled: true });
    ingestUpdate(context.db, channelPostFixture(), { mediaEnabled: true });
    const mediaRow = context.db
      .prepare('SELECT id FROM message_media LIMIT 1')
      .get() as { id: string };
    const sha256 = 'c'.repeat(64);
    context.db
      .prepare(
        `UPDATE message_media
         SET cache_status = 'ready', storage_key = ?, content_type = 'image/jpeg',
             sha256 = ?, byte_length = 4096
         WHERE id = ?`,
      )
      .run('koharu/media/blob', sha256, mediaRow.id);
    return { ...context, mediaId: mediaRow.id, sha256 };
  }

  it('serves ready media for the current revision of a visible message', async () => {
    const { db, mediaId, sha256 } = setupReadyMedia();
    const calls: Array<string | undefined> = [];
    const storage = {
      get: async (_key: string, range?: string) => {
        calls.push(range);
        return {
          Body: { transformToWebStream: () => new Response('1234567890').body as ReadableStream<Uint8Array> },
        };
      },
    } as unknown as MediaStorage;
    const reader = new S3PublicMediaReader(db, storage);

    const handle = await reader.stat(mediaId);
    expect(handle).not.toBeNull();
    expect(handle!.byteLength).toBe(4096);
    expect(handle!.contentType).toBe('image/jpeg');
    expect(handle!.etag).toBe(`"${sha256}"`);

    const stream = await handle!.open({ end: 9, length: 10, start: 0 });
    expect(await new Response(stream).text()).toBe('1234567890');
    expect(calls).toEqual(['bytes=0-9']);
  });

  it('hides media from tombstoned messages and from superseded revisions', async () => {
    const { db, mediaId } = setupReadyMedia();
    const storage = { get: async () => ({}) } as unknown as MediaStorage;
    const reader = new S3PublicMediaReader(db, storage);

    db.prepare('UPDATE messages SET tombstoned_at = ?').run(new Date().toISOString());
    expect(await reader.stat(mediaId)).toBeNull();

    db.prepare('UPDATE messages SET tombstoned_at = NULL').run();
    expect(await reader.stat(mediaId)).not.toBeNull();

    ingestUpdate(db, editedChannelPostFixture({ text: 'Edited media post' }), {
      mediaEnabled: true,
    });
    expect(await reader.stat(mediaId)).toBeNull();
  });

  it('proxies media through /api/v1/media/:id with ETag, HEAD and Range support', async () => {
    const bytes = new TextEncoder().encode('hello-media-bytes');
    const etag = '"etag-1"';
    const handle = {
      byteLength: bytes.byteLength,
      contentType: 'image/jpeg',
      etag,
      variant: 'original' as const,
      open: async (range: { end: number; start: number } | null) => {
        const slice = range ? bytes.slice(range.start, range.end + 1) : bytes;
        return new Response(slice).body as ReadableStream<Uint8Array>;
      },
    };
    const mediaId = '019bf894-2b6c-7b18-bd70-0ad6349a4a01';
    const reader: PublicMediaReader = {
      stat: async (id) => (id === mediaId ? handle : null),
    };
    const { app } = createTestContext({ media: reader });
    const base = 'https://api.example.com';

    const full = await app.request(`${base}/api/v1/media/${mediaId}`);
    expect(full.status).toBe(200);
    expect(full.headers.get('content-type')).toBe('image/jpeg');
    expect(full.headers.get('etag')).toBe(etag);
    expect(full.headers.get('cache-control')).toBe('public, no-cache');
    expect(full.headers.get('accept-ranges')).toBe('bytes');
    expect(await full.text()).toBe('hello-media-bytes');

    const notModified = await app.request(`${base}/api/v1/media/${mediaId}`, {
      headers: { 'If-None-Match': etag },
    });
    expect(notModified.status).toBe(304);

    const head = await app.request(`${base}/api/v1/media/${mediaId}`, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-length')).toBe(String(bytes.byteLength));
    expect(await head.text()).toBe('');

    const partial = await app.request(`${base}/api/v1/media/${mediaId}`, {
      headers: { Range: 'bytes=0-4' },
    });
    expect(partial.status).toBe(206);
    expect(partial.headers.get('content-range')).toBe(`bytes 0-4/${bytes.byteLength}`);
    expect(partial.headers.get('content-length')).toBe('5');
    expect(await partial.text()).toBe('hello');

    const unsatisfiable = await app.request(`${base}/api/v1/media/${mediaId}`, {
      headers: { Range: 'bytes=50-60' },
    });
    expect(unsatisfiable.status).toBe(416);
    expect(unsatisfiable.headers.get('content-range')).toBe(`bytes */${bytes.byteLength}`);

    const unknown = await app.request(
      `${base}/api/v1/media/019bf894-2b6c-7b18-bd70-0ad6349a4a02`,
    );
    expect(unknown.status).toBe(404);
    expect(await readJson<{ error: { code: string } }>(unknown)).toMatchObject({
      error: { code: 'media_not_found' },
    });

    const invalid = await app.request(`${base}/api/v1/media/not-a-uuid`);
    expect(invalid.status).toBe(400);
    expect(await readJson<{ error: { code: string } }>(invalid)).toMatchObject({
      error: { code: 'invalid_media_id' },
    });
  });

  it('does not register the media route while media storage is disabled', async () => {
    const { app, db } = createTestContext();
    ingestUpdate(db, channelPostFixture());
    const response = await app.request(
      `https://api.example.com/api/v1/media/019bf894-2b6c-7b18-bd70-0ad6349a4a01`,
    );
    expect(response.status).toBe(404);
  });

  it('keeps media listed in the message but without URL when reader returns null', async () => {
    const { app, db } = createTestContext({ mediaEnabled: true });
    ingestUpdate(db, channelPostFixture(), { mediaEnabled: true });
    const page = await readJson<{
      items: Array<{ media: Array<{ cacheStatus: string; originalUrl: string | null }> }>;
    }>(await app.request(`https://api.example.com/api/v1/messages?channel=${TEST_CHANNEL_ID}`));
    expect(page.items[0]!.media[0]!.cacheStatus).toBe('pending');
    expect(page.items[0]!.media[0]!.originalUrl).toBeNull();
  });
});
