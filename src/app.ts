import { getConnInfo } from '@hono/node-server/conninfo';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import type { PublicApiConfig } from './config.js';
import {
  decodeCommentCursor,
  decodeLatestMessageCursor,
  decodeMessageCursor,
  encodeCommentCursor,
  encodeLatestMessageCursor,
  encodeMessageCursor,
  type CommentCursor,
  type LatestMessageCursor,
  type MessageCursor,
} from './http/cursor.js';
import { FixedWindowRateLimiter, matchCorsOrigin } from './http/public-policy.js';
import { EMOJI_ID_PATTERN, type EmojiReader } from './media/emoji.js';
import { resolveMediaByteRange } from './media/http-range.js';
import type { PublicMediaReader } from './media/reader.js';
import { buildRssDocument } from './messages/rss.js';
import {
  decodeMessageSearchCursor,
  encodeMessageSearchCursor,
  type MessageSearchCursor,
  type MessageSearchKey,
  type MessageSearchSort,
  unicodeLength,
} from './messages/search.js';
import type { MessageDiscoveryReader, MessageReader } from './messages/types.js';

export interface HealthResponse {
  service: 'koharu-suite';
  status: 'ok';
  version: string;
}

export interface ApiErrorResponse {
  error: {
    code: string;
    message: string;
  };
}

export interface AppDependencies {
  canonicalOrigin: string;
  discovery: MessageDiscoveryReader;
  emoji?: EmojiReader | null;
  media: PublicMediaReader | null;
  messages: MessageReader;
  publicApi: PublicApiConfig;
  publicClientAddress: (context: Context) => string;
  readiness: () => Promise<void> | void;
  version: string;
}

const uuidSchema = z.uuid();
const listLimitSchema = z.coerce.number().int().min(1).max(100).default(50);
const MAX_VISIBLE_CHANNEL_IDS = 32;

function apiError(code: string, message: string): ApiErrorResponse {
  return { error: { code, message } };
}

function defaultPublicClientAddress(context: Context): string {
  try {
    return getConnInfo(context).remote.address ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

function forwardedAddress(context: Context): string | null {
  const value = context.req.header('X-Forwarded-For')?.split(',')[0]?.trim();
  return value && value.length <= 128 ? value : null;
}

function parseSearchTimestamp(value: string | undefined): Date | null | false {
  if (value === undefined) {
    return null;
  }
  if (!value.endsWith('Z')) {
    return false;
  }
  const timestamp = new Date(value);
  if (!Number.isFinite(timestamp.getTime()) || timestamp.toISOString() !== value) {
    return false;
  }
  return timestamp;
}

function parseVisibleChannelIds(
  context: Context,
):
  | { channelIds: string[]; success: true }
  | { error: 'invalid_channel' | 'too_many_channels'; success: false } {
  const values = new URL(context.req.url).searchParams.getAll('channel');
  const channelIds: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const normalized = value.trim().toLowerCase();
    if (!uuidSchema.safeParse(normalized).success) {
      return { error: 'invalid_channel', success: false };
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      channelIds.push(normalized);
    }
  }
  if (channelIds.length > MAX_VISIBLE_CHANNEL_IDS) {
    return { error: 'too_many_channels', success: false };
  }
  return { channelIds, success: true };
}

function matchesIfNoneMatch(header: string | undefined, etag: string): boolean {
  if (header === undefined) {
    return false;
  }
  const value = header.trim();
  if (value === '*') {
    return true;
  }

  const comparableEtag = etag.startsWith('W/') ? etag.slice(2) : etag;
  let matched = false;
  let offset = 0;
  while (offset < value.length) {
    while (value[offset] === ' ' || value[offset] === '\t') {
      offset += 1;
    }
    if (value.startsWith('W/', offset)) {
      offset += 2;
    }
    if (value[offset] !== '"') {
      return false;
    }
    const tagStart = offset;
    offset += 1;
    while (offset < value.length && value[offset] !== '"') {
      const code = value.charCodeAt(offset);
      if (code < 0x21 || code === 0x7f) {
        return false;
      }
      offset += 1;
    }
    if (offset >= value.length) {
      return false;
    }
    offset += 1;
    if (value.slice(tagStart, offset) === comparableEtag) {
      matched = true;
    }
    while (value[offset] === ' ' || value[offset] === '\t') {
      offset += 1;
    }
    if (offset === value.length) {
      break;
    }
    if (value[offset] !== ',') {
      return false;
    }
    offset += 1;
  }
  return matched;
}

export function createApp(dependencies: AppDependencies): Hono {
  const resolved = dependencies;
  const mediaEnabled = resolved.media !== null;
  const app = new Hono();
  const limiter = new FixedWindowRateLimiter({
    max: resolved.publicApi.rateLimitMax,
    maxBuckets: 10_000,
    windowMs: resolved.publicApi.rateLimitWindowMs,
  });

  const healthResponse = (): HealthResponse => ({
    service: 'koharu-suite',
    status: 'ok',
    version: resolved.version,
  });

  app.use('/api/v1/*', async (context, next) => {
    const origin = matchCorsOrigin(context.req.header('Origin'), resolved.publicApi.corsOrigins);
    if (resolved.publicApi.corsOrigins.size > 0) {
      context.header('Vary', 'Origin');
    }
    if (origin) {
      context.header('Access-Control-Allow-Origin', origin);
      context.header('Access-Control-Allow-Methods', 'GET, HEAD');
      context.header(
        'Access-Control-Allow-Headers',
        'Content-Type, Range, If-Range, If-None-Match',
      );
      context.header(
        'Access-Control-Expose-Headers',
        'Content-Length, Content-Range, ETag, Last-Modified, Accept-Ranges',
      );
    }
    if (context.req.method === 'OPTIONS') {
      return context.body(null, 204);
    }
    if (context.req.method !== 'GET' && context.req.method !== 'HEAD') {
      await next();
      return;
    }

    const address =
      (resolved.publicApi.trustProxy ? forwardedAddress(context) : null) ??
      resolved.publicClientAddress(context);
    const decision = limiter.consume(address);
    context.header('RateLimit-Limit', String(decision.limit));
    context.header('RateLimit-Remaining', String(decision.remaining));
    context.header('RateLimit-Reset', String(Math.ceil(decision.resetAt / 1_000)));
    if (!decision.allowed) {
      context.header('Retry-After', String(decision.retryAfterSeconds));
      return context.json(apiError('rate_limited', 'Too many requests'), 429);
    }
    await next();
  });

  app.get('/healthz', (context) => context.json(healthResponse()));
  app.get('/readyz', async (context) => {
    try {
      await resolved.readiness();
      return context.json(healthResponse());
    } catch {
      return context.json(apiError('not_ready', 'Database is unavailable'), 503);
    }
  });
  app.get('/api/v1/health', (context) => context.json(healthResponse()));
  app.get('/api/v1/channels', async (context) =>
    context.json({ items: await resolved.messages.listChannels() }),
  );

  app.get('/api/v1/search/messages', async (context) => {
    const query = context.req.query('q')?.trim() ?? '';
    const queryLength = unicodeLength(query);
    if (queryLength < 1 || queryLength > 200) {
      return context.json(
        apiError('invalid_query', 'q must contain between 1 and 200 Unicode characters'),
        400,
      );
    }

    const parsedChannels = parseVisibleChannelIds(context);
    if (!parsedChannels.success) {
      if (parsedChannels.error === 'invalid_channel') {
        return context.json(
          apiError('invalid_channel', 'channel must be a suite channel UUID'),
          400,
        );
      }
      return context.json(
        apiError(
          'too_many_channels',
          `channel accepts at most ${MAX_VISIBLE_CHANNEL_IDS} unique IDs`,
        ),
        400,
      );
    }
    const channelId =
      parsedChannels.channelIds.length === 1 ? (parsedChannels.channelIds[0] ?? null) : null;
    const channelIds = parsedChannels.channelIds.length > 1 ? parsedChannels.channelIds : undefined;
    const from = parseSearchTimestamp(context.req.query('from'));
    const to = parseSearchTimestamp(context.req.query('to'));
    if (from === false || to === false || (from !== null && to !== null && from >= to)) {
      return context.json(
        apiError('invalid_time_range', 'from and to must be canonical UTC timestamps with from earlier than to'),
        400,
      );
    }

    const rawSort = context.req.query('sort');
    const parsedSort =
      rawSort === undefined || rawSort === 'relevance' || rawSort === 'newest'
        ? rawSort
        : 'invalid';
    if (parsedSort === 'invalid') {
      return context.json(apiError('invalid_sort', 'sort must be relevance or newest'), 400);
    }
    const shortQuery = queryLength < 3;
    const sort: MessageSearchSort = parsedSort ?? (shortQuery ? 'newest' : 'relevance');
    const boundedShortRange =
      channelId !== null &&
      from !== null &&
      to !== null &&
      to.getTime() - from.getTime() <= 31 * 24 * 60 * 60 * 1_000;
    if (shortQuery && (!boundedShortRange || sort !== 'newest')) {
      return context.json(
        apiError(
          'short_query_requires_bounded_scope',
          '1-2 character searches require one channel, a UTC window of at most 31 days, and newest sorting',
        ),
        400,
      );
    }

    const maxLimit = shortQuery ? 20 : 50;
    const parsedLimit = z.coerce
      .number()
      .int()
      .min(1)
      .max(maxLimit)
      .default(20)
      .safeParse(context.req.query('limit'));
    if (!parsedLimit.success) {
      return context.json(
        apiError('invalid_limit', `limit must be between 1 and ${maxLimit}`),
        400,
      );
    }

    const key: MessageSearchKey = {
      channelId,
      ...(channelIds ? { channelIds } : {}),
      from: from?.toISOString() ?? null,
      query,
      sort,
      to: to?.toISOString() ?? null,
    };
    let cursor: MessageSearchCursor | undefined;
    const encodedCursor = context.req.query('cursor');
    if (encodedCursor !== undefined) {
      try {
        cursor = decodeMessageSearchCursor(encodedCursor, key);
      } catch {
        return context.json(apiError('invalid_cursor', 'cursor is invalid'), 400);
      }
    }
    const page = await resolved.discovery.searchMessages({
      ...key,
      ...(cursor ? { cursor } : {}),
      limit: parsedLimit.data,
    });
    if (!page) {
      return context.json(apiError('channel_not_found', 'Channel was not found'), 404);
    }
    return context.json({
      items: page.items,
      mode: page.mode,
      nextCursor: page.nextCursor ? encodeMessageSearchCursor(page.nextCursor) : null,
    });
  });

  const serveRss = async (context: Context, channelId?: string) => {
    const feed = await resolved.discovery.getFeed(channelId);
    if (!feed) {
      return context.json(apiError('channel_not_found', 'Channel was not found'), 404);
    }
    const selfPath =
      channelId === undefined
        ? '/api/v1/rss.xml'
        : `/api/v1/channels/${encodeURIComponent(channelId)}/rss.xml`;
    const document = buildRssDocument({
      canonicalOrigin: resolved.canonicalOrigin,
      feed,
      selfPath,
    });
    context.header('Cache-Control', 'public, no-cache');
    context.header('Content-Type', 'application/rss+xml; charset=utf-8');
    context.header('Content-Length', String(document.byteLength));
    context.header('ETag', document.etag);
    context.header('Last-Modified', document.lastModified);
    if (matchesIfNoneMatch(context.req.header('If-None-Match'), document.etag)) {
      return context.body(null, 304);
    }
    if (context.req.method === 'HEAD') {
      return context.body(null, 200);
    }
    return context.body(document.body, 200);
  };
  app.on(['GET', 'HEAD'], '/api/v1/rss.xml', (context) => serveRss(context));
  app.on(['GET', 'HEAD'], '/api/v1/channels/:id/rss.xml', async (context) => {
    const parsedChannelId = uuidSchema.safeParse(context.req.param('id'));
    if (!parsedChannelId.success) {
      return context.json(apiError('invalid_channel', 'id must be a suite channel UUID'), 400);
    }
    return serveRss(context, parsedChannelId.data);
  });

  if (resolved.media !== null) {
    const media = resolved.media;
    app.on(['GET', 'HEAD'], '/api/v1/media/:id', async (context) => {
      const parsedObjectId = uuidSchema.safeParse(context.req.param('id'));
      if (!parsedObjectId.success) {
        context.header('Cache-Control', 'private, no-store');
        return context.json(
          apiError('invalid_media_id', 'id must be a suite media object UUID'),
          400,
        );
      }
      const opened = await media.stat(parsedObjectId.data);
      if (!opened) {
        context.header('Cache-Control', 'private, no-store');
        return context.json(apiError('media_not_found', 'Media was not found'), 404);
      }

      context.header('Content-Type', opened.contentType);
      context.header('ETag', opened.etag);
      context.header('Cache-Control', 'public, no-cache');
      context.header('X-Content-Type-Options', 'nosniff');
      if (opened.variant === 'original') {
        context.header('Accept-Ranges', 'bytes');
      }

      if (matchesIfNoneMatch(context.req.header('If-None-Match'), opened.etag)) {
        return context.body(null, 304);
      }

      if (context.req.method === 'HEAD') {
        context.header('Content-Length', String(opened.byteLength));
        return context.body(null, 200);
      }

      const requestedRange =
        opened.variant === 'original' &&
        (context.req.header('If-Range') === undefined ||
          context.req.header('If-Range') === opened.etag)
          ? resolveMediaByteRange(context.req.header('Range'), opened.byteLength)
          : null;
      if (requestedRange === 'unsatisfiable') {
        context.header('Cache-Control', 'private, no-store');
        context.header('Content-Range', `bytes */${opened.byteLength}`);
        return context.body(null, 416);
      }
      if (requestedRange) {
        const stream = await opened.open(requestedRange);
        if (!stream) {
          context.header('Cache-Control', 'private, no-store');
          return context.json(apiError('media_not_found', 'Media was not found'), 404);
        }
        context.header('Content-Length', String(requestedRange.length));
        context.header(
          'Content-Range',
          `bytes ${requestedRange.start}-${requestedRange.end}/${opened.byteLength}`,
        );
        return context.body(stream, 206);
      }

      const stream = await opened.open(null);
      if (!stream) {
        context.header('Cache-Control', 'private, no-store');
        return context.json(apiError('media_not_found', 'Media was not found'), 404);
      }
      context.header('Content-Length', String(opened.byteLength));
      return context.body(stream, 200);
    });
  }

  app.get('/api/v1/messages', async (context) => {
    const parsedChannelId = uuidSchema.safeParse(context.req.query('channel'));
    if (!parsedChannelId.success) {
      return context.json(
        apiError('invalid_channel', 'channel must be a suite channel UUID'),
        400,
      );
    }
    const parsedLimit = listLimitSchema.safeParse(context.req.query('limit'));
    if (!parsedLimit.success) {
      return context.json(apiError('invalid_limit', 'limit must be between 1 and 100'), 400);
    }

    let cursor: MessageCursor | undefined;
    const encodedCursor = context.req.query('cursor');
    if (encodedCursor !== undefined) {
      try {
        cursor = decodeMessageCursor(encodedCursor, { channelId: parsedChannelId.data });
      } catch {
        return context.json(apiError('invalid_cursor', 'cursor is invalid'), 400);
      }
    }
    const page = await resolved.messages.listMessages(parsedChannelId.data, {
      ...(cursor ? { cursor } : {}),
      limit: parsedLimit.data,
    });
    if (!page) {
      return context.json(apiError('channel_not_found', 'Channel was not found'), 404);
    }

    return context.json({
      items: page.items,
      nextCursor: page.nextCursor ? encodeMessageCursor(page.nextCursor) : null,
    });
  });

  app.get('/api/v1/messages/latest', async (context) => {
    const parsedChannels = parseVisibleChannelIds(context);
    if (!parsedChannels.success) {
      if (parsedChannels.error === 'invalid_channel') {
        return context.json(
          apiError('invalid_channel', 'channel must be a suite channel UUID'),
          400,
        );
      }
      return context.json(
        apiError(
          'too_many_channels',
          `channel accepts at most ${MAX_VISIBLE_CHANNEL_IDS} unique IDs`,
        ),
        400,
      );
    }
    const parsedLimit = listLimitSchema.safeParse(context.req.query('limit'));
    if (!parsedLimit.success) {
      return context.json(apiError('invalid_limit', 'limit must be between 1 and 100'), 400);
    }
    let cursor: LatestMessageCursor | undefined;
    const encodedCursor = context.req.query('cursor');
    if (encodedCursor !== undefined) {
      try {
        cursor = decodeLatestMessageCursor(encodedCursor, parsedChannels.channelIds);
      } catch {
        return context.json(apiError('invalid_cursor', 'cursor is invalid'), 400);
      }
    }
    const page = await resolved.messages.listLatestMessages({
      channelIds: parsedChannels.channelIds,
      ...(cursor ? { cursor } : {}),
      limit: parsedLimit.data,
    });
    return context.json({
      items: page.items,
      nextCursor: page.nextCursor
        ? encodeLatestMessageCursor(page.nextCursor, parsedChannels.channelIds)
        : null,
    });
  });

  app.get('/api/v1/messages/:id/context', async (context) => {
    const parsedMessageId = uuidSchema.safeParse(context.req.param('id'));
    if (!parsedMessageId.success) {
      return context.json(
        apiError('invalid_message_id', 'id must be a suite message UUID'),
        400,
      );
    }
    const result = await resolved.messages.getMessageContext(parsedMessageId.data);
    if (!result) {
      return context.json(apiError('message_not_found', 'Message was not found'), 404);
    }
    return context.json(result);
  });

  app.get('/api/v1/messages/:id/comments', async (context) => {
    const parsedMessageId = uuidSchema.safeParse(context.req.param('id'));
    if (!parsedMessageId.success) {
      return context.json(
        apiError('invalid_message_id', 'id must be a suite message UUID'),
        400,
      );
    }
    const parsedLimit = z.coerce
      .number()
      .int()
      .min(1)
      .max(50)
      .default(20)
      .safeParse(context.req.query('limit'));
    if (!parsedLimit.success) {
      return context.json(apiError('invalid_limit', 'limit must be between 1 and 50'), 400);
    }
    let cursor: CommentCursor | undefined;
    const encodedCursor = context.req.query('cursor');
    if (encodedCursor !== undefined) {
      try {
        cursor = decodeCommentCursor(encodedCursor, parsedMessageId.data);
      } catch {
        return context.json(apiError('invalid_cursor', 'cursor is invalid'), 400);
      }
    }
    const page = await resolved.messages.listComments(parsedMessageId.data, {
      ...(cursor ? { cursor } : {}),
      limit: parsedLimit.data,
    });
    if (!page) {
      return context.json(apiError('message_not_found', 'Message was not found'), 404);
    }
    return context.json({
      items: page.items,
      nextCursor: page.nextCursor ? encodeCommentCursor(page.nextCursor) : null,
    });
  });

  if (resolved.emoji) {
    const emoji = resolved.emoji;
    app.on(['GET', 'HEAD'], '/api/v1/emoji/:emojiId', async (context) => {
      const emojiId = context.req.param('emojiId');
      if (!EMOJI_ID_PATTERN.test(emojiId)) {
        return context.json(
          apiError('invalid_emoji_id', 'emojiId must be a numeric Telegram custom emoji id'),
          400,
        );
      }
      const asset = await emoji.get(emojiId);
      if (!asset) {
        context.header('Cache-Control', 'public, max-age=300');
        return context.json(apiError('emoji_not_found', 'Emoji was not found'), 404);
      }
      context.header('Content-Type', asset.contentType);
      context.header('ETag', asset.etag);
      context.header('Cache-Control', 'public, max-age=86400');
      context.header('X-Content-Type-Options', 'nosniff');
      if (matchesIfNoneMatch(context.req.header('If-None-Match'), asset.etag)) {
        return context.body(null, 304);
      }
      context.header('Content-Length', String(asset.body.byteLength));
      if (context.req.method === 'HEAD') {
        return context.body(null, 200);
      }
      return context.body(asset.body, 200);
    });
  }

  app.get('/api/v1/messages/:id', async (context) => {
    const parsedMessageId = uuidSchema.safeParse(context.req.param('id'));
    if (!parsedMessageId.success) {
      return context.json(
        apiError('invalid_message_id', 'id must be a suite message UUID'),
        400,
      );
    }
    const message = await resolved.messages.getMessage(parsedMessageId.data);
    if (!message) {
      return context.json(apiError('message_not_found', 'Message was not found'), 404);
    }
    return context.json(message);
  });

  return app;
}

export { defaultPublicClientAddress };
