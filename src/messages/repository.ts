import type { Db } from '../db/database.js';
import type { NormalizedMediaKind, NormalizedMessageEntity } from '../telegram/types.js';
import type { MessageFeed } from './rss.js';
import {
  escapeLikePattern,
  messageSearchQueryHash,
  messageSearchSnippet,
  type MessageSearchItem,
  type MessageSearchOptions,
  type MessageSearchPage,
  unicodeLength,
} from './search.js';
import type {
  LatestMessageListOptions,
  LatestMessagePage,
  MessageContext,
  MessageContextReference,
  MessageDiscoveryReader,
  MessageListOptions,
  MessagePage,
  MessageReader,
  PublicChannel,
  PublicMedia,
  PublicMessage,
} from './types.js';

const FEED_LIMIT = 50;

interface MessageRow {
  authorSignature: string | null;
  channelId: string;
  channelTitle: string;
  channelUpdatedAt: string;
  channelUsername: string | null;
  contentKind: 'text' | 'caption' | 'none';
  entitiesJson: string;
  html: string | null;
  mediaGroupId: string | null;
  messageId: string;
  publishedAt: string;
  revisionId: string;
  revisionNumber: number;
  telegramMessageId: string;
  text: string | null;
  updatedAt: string;
}

interface SearchRow extends MessageRow {
  score: number | null;
}

interface MediaRow {
  byte_length: number | null;
  cache_status: 'pending' | 'ready' | 'unavailable';
  content_type: string | null;
  duration: number | null;
  file_name: string | null;
  file_size: string | null;
  height: number | null;
  id: string;
  kind: string;
  mime_type: string | null;
  position: number;
  revision_id: string;
  sha256: string | null;
  storage_key: string | null;
  width: number | null;
}

interface ContextRow {
  channelId: string;
  id: string;
  publishedAt: string;
  text: string | null;
}

export interface MessageRepositoryOptions {
  mediaEnabled: boolean;
  mediaPublicBaseUrl: string | null;
}

const MESSAGE_SELECT = `
  SELECT r.author_signature AS authorSignature,
         c.id AS channelId,
         c.title AS channelTitle,
         c.username AS channelUsername,
         c.updated_at AS channelUpdatedAt,
         r.content_kind AS contentKind,
         r.entities_json AS entitiesJson,
         r.html AS html,
         r.media_group_id AS mediaGroupId,
         m.id AS messageId,
         m.published_at AS publishedAt,
         r.id AS revisionId,
         r.revision_number AS revisionNumber,
         m.telegram_message_id AS telegramMessageId,
         r.text AS text,
         m.updated_at AS updatedAt
  FROM messages m
  JOIN channels c ON c.id = m.channel_id
  JOIN message_revisions r ON r.message_id = m.id
    AND r.revision_number = m.current_revision_number
`;

function parseEntities(value: string): NormalizedMessageEntity[] {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? (parsed as NormalizedMessageEntity[]) : [];
  } catch {
    return [];
  }
}

function sourceUrl(username: string | null, telegramMessageId: string): string | null {
  return username ? `https://t.me/${username}/${telegramMessageId}` : null;
}

function messagePreview(text: string | null): string | null {
  const normalized = text?.replaceAll(/\s+/gu, ' ').trim();
  if (!normalized) {
    return null;
  }
  const characters = Array.from(normalized);
  return characters.length <= 40 ? normalized : `${characters.slice(0, 39).join('')}…`;
}

function ftsPhrase(query: string): string {
  return `"${query.replaceAll('"', '""')}"`;
}

function joinPublicUrl(base: string, key: string): string {
  const encoded = key.split('/').map((segment) => encodeURIComponent(segment)).join('/');
  return `${base}/${encoded}`;
}

function newestTailCondition(): string {
  return '(m.published_at < ? OR (m.published_at = ? AND m.id < ?))';
}

export class SqliteMessageRepository implements MessageReader, MessageDiscoveryReader {
  constructor(
    private readonly db: Db,
    private readonly options: MessageRepositoryOptions,
  ) {}

  async listChannels(): Promise<PublicChannel[]> {
    const rows = this.db
      .prepare('SELECT id, title, username FROM channels ORDER BY title ASC, id ASC')
      .all() as { id: string; title: string; username: string | null }[];
    return rows.map((row) => ({ id: row.id, title: row.title, username: row.username }));
  }

  async listMessages(channelId: string, options: MessageListOptions): Promise<MessagePage | null> {
    const channel = this.db.prepare('SELECT 1 AS ok FROM channels WHERE id = ?').get(channelId);
    if (!channel) {
      return null;
    }

    const conditions = ['m.channel_id = ?', 'm.tombstoned_at IS NULL'];
    const params: string[] = [channelId];
    if (options.cursor) {
      conditions.push(newestTailCondition());
      params.push(options.cursor.publishedAt, options.cursor.publishedAt, options.cursor.messageId);
    }
    const rows = this.db
      .prepare(
        `${MESSAGE_SELECT} WHERE ${conditions.join(' AND ')}
         ORDER BY m.published_at DESC, m.id DESC LIMIT ?`,
      )
      .all(...params, options.limit + 1) as MessageRow[];

    const hasMore = rows.length > options.limit;
    const pageRows = rows.slice(0, options.limit);
    const items = this.attachMedia(pageRows);
    const last = pageRows.at(-1);
    return {
      items,
      nextCursor:
        hasMore && last
          ? {
              channelId: last.channelId,
              messageId: last.messageId,
              publishedAt: last.publishedAt,
            }
          : null,
    };
  }

  async listLatestMessages(options: LatestMessageListOptions): Promise<LatestMessagePage> {
    const snapshotAt = options.cursor?.snapshotAt ?? new Date().toISOString();
    const conditions = [
      'm.tombstoned_at IS NULL',
      'm.created_at <= ?',
      'm.updated_at <= ?',
    ];
    const params: string[] = [snapshotAt, snapshotAt];

    if (options.channelIds.length > 0) {
      conditions.push(
        `m.channel_id IN (${options.channelIds.map(() => '?').join(', ')})`,
      );
      params.push(...options.channelIds);
    }
    if (options.cursor) {
      conditions.push(newestTailCondition());
      params.push(
        options.cursor.publishedAt,
        options.cursor.publishedAt,
        options.cursor.messageId,
      );
    }

    const rows = this.db
      .prepare(
        `${MESSAGE_SELECT} WHERE ${conditions.join(' AND ')}
         ORDER BY m.published_at DESC, m.id DESC LIMIT ?`,
      )
      .all(...params, options.limit + 1) as MessageRow[];

    const hasMore = rows.length > options.limit;
    const pageRows = rows.slice(0, options.limit);
    const items = this.attachMedia(pageRows);
    const last = pageRows.at(-1);
    return {
      items,
      nextCursor:
        hasMore && last
          ? {
              channelId: last.channelId,
              messageId: last.messageId,
              publishedAt: last.publishedAt,
              snapshotAt,
            }
          : null,
    };
  }

  async getMessage(id: string): Promise<PublicMessage | null> {
    const rows = this.db
      .prepare(`${MESSAGE_SELECT} WHERE m.id = ? AND m.tombstoned_at IS NULL LIMIT 1`)
      .all(id) as MessageRow[];
    return this.attachMedia(rows)[0] ?? null;
  }

  async getMessageContext(id: string): Promise<MessageContext | null> {
    const anchorRows = this.db
      .prepare(`${MESSAGE_SELECT} WHERE m.id = ? AND m.tombstoned_at IS NULL LIMIT 1`)
      .all(id) as MessageRow[];
    const anchor = anchorRows[0];
    if (!anchor) {
      return null;
    }
    const [message] = this.attachMedia(anchorRows);
    if (!message) {
      return null;
    }

    const newer = this.db
      .prepare(
        `SELECT m.channel_id AS channelId, m.id AS id, m.published_at AS publishedAt,
                r.text AS text
         FROM messages m
         JOIN message_revisions r ON r.message_id = m.id
           AND r.revision_number = m.current_revision_number
         WHERE m.channel_id = ? AND m.tombstoned_at IS NULL
           AND (m.published_at > ? OR (m.published_at = ? AND m.id > ?))
         ORDER BY m.published_at ASC, m.id ASC LIMIT 1`,
      )
      .get(anchor.channelId, anchor.publishedAt, anchor.publishedAt, anchor.messageId) as
      | ContextRow
      | undefined;
    const older = this.db
      .prepare(
        `SELECT m.channel_id AS channelId, m.id AS id, m.published_at AS publishedAt,
                r.text AS text
         FROM messages m
         JOIN message_revisions r ON r.message_id = m.id
           AND r.revision_number = m.current_revision_number
         WHERE m.channel_id = ? AND m.tombstoned_at IS NULL
           AND (m.published_at < ? OR (m.published_at = ? AND m.id < ?))
         ORDER BY m.published_at DESC, m.id DESC LIMIT 1`,
      )
      .get(anchor.channelId, anchor.publishedAt, anchor.publishedAt, anchor.messageId) as
      | ContextRow
      | undefined;

    return {
      message,
      newer: newer ? this.contextReference(newer) : null,
      older: older ? this.contextReference(older) : null,
    };
  }

  async getFeed(channelId?: string): Promise<MessageFeed | null> {
    let channel: MessageFeed['channel'] = null;
    if (channelId !== undefined) {
      const row = this.db
        .prepare('SELECT id, title, username, updated_at AS updatedAt FROM channels WHERE id = ?')
        .get(channelId) as
        | { id: string; title: string; updatedAt: string; username: string | null }
        | undefined;
      if (!row) {
        return null;
      }
      channel = {
        id: row.id,
        title: row.title,
        updatedAt: row.updatedAt,
        username: row.username,
      };
    }

    const rows =
      channelId === undefined
        ? (this.db
            .prepare(
              `${MESSAGE_SELECT} WHERE m.tombstoned_at IS NULL
               ORDER BY m.published_at DESC, m.id DESC LIMIT ?`,
            )
            .all(FEED_LIMIT) as MessageRow[])
        : (this.db
            .prepare(
              `${MESSAGE_SELECT} WHERE m.tombstoned_at IS NULL AND m.channel_id = ?
               ORDER BY m.published_at DESC, m.id DESC LIMIT ?`,
            )
            .all(channelId, FEED_LIMIT) as MessageRow[]);
    const items = rows.map((row) => this.publicMessage(row, []));

    let latestMessageUpdate: string | null = null;
    for (const row of rows) {
      const rowUpdate =
        row.channelUpdatedAt > row.updatedAt ? row.channelUpdatedAt : row.updatedAt;
      if (!latestMessageUpdate || rowUpdate > latestMessageUpdate) {
        latestMessageUpdate = rowUpdate;
      }
    }
    const channelUpdate = channel ? channel.updatedAt : null;
    const updatedAt =
      latestMessageUpdate && channelUpdate
        ? latestMessageUpdate > channelUpdate
          ? latestMessageUpdate
          : channelUpdate
        : (latestMessageUpdate ?? channelUpdate);

    return {
      channel,
      items,
      updatedAt: updatedAt ?? null,
    };
  }

  async searchMessages(options: MessageSearchOptions): Promise<MessageSearchPage | null> {
    if (options.channelId !== null) {
      const channel = this.db
        .prepare('SELECT 1 AS ok FROM channels WHERE id = ?')
        .get(options.channelId);
      if (!channel) {
        return null;
      }
    }

    const snapshotAt = options.cursor?.snapshotAt ?? new Date().toISOString();
    const queryLength = unicodeLength(options.query);
    const short = queryLength < 3;
    const relevance = !short && options.sort === 'relevance';
    const conditions = [
      'm.tombstoned_at IS NULL',
      'r.text IS NOT NULL',
      'm.created_at <= ?',
      'm.updated_at <= ?',
    ];
    const params: Array<string | number> = [snapshotAt, snapshotAt];

    if (options.channelId !== null) {
      conditions.push('m.channel_id = ?');
      params.push(options.channelId);
    }
    if (options.channelIds && options.channelIds.length > 0) {
      conditions.push(`m.channel_id IN (${options.channelIds.map(() => '?').join(', ')})`);
      params.push(...options.channelIds);
    }
    if (options.from !== null) {
      conditions.push('m.published_at >= ?');
      params.push(options.from);
    }
    if (options.to !== null) {
      conditions.push('m.published_at < ?');
      params.push(options.to);
    }

    if (short) {
      conditions.push("r.text LIKE ? ESCAPE '\\'");
      params.push(`%${escapeLikePattern(options.query)}%`);
    } else {
      conditions.push('message_revisions_fts MATCH ?');
      params.push(ftsPhrase(options.query));
    }

    const scoreExpression = '1.0 / (1.0 + abs(bm25(message_revisions_fts)))';
    if (options.cursor) {
      if (relevance) {
        if (options.cursor.score === null) {
          throw new Error('Relevance cursor is missing its score');
        }
        conditions.push(
          `(${scoreExpression} < ? OR (${scoreExpression} = ? AND ${newestTailCondition()}))`,
        );
        params.push(
          options.cursor.score,
          options.cursor.score,
          options.cursor.publishedAt,
          options.cursor.publishedAt,
          options.cursor.messageId,
        );
      } else {
        conditions.push(newestTailCondition());
        params.push(
          options.cursor.publishedAt,
          options.cursor.publishedAt,
          options.cursor.messageId,
        );
      }
    }

    const ftsJoin = short
      ? ''
      : 'JOIN message_revisions_fts ON message_revisions_fts.rowid = r.rowid';
    const scoreSelect = relevance ? `${scoreExpression} AS score` : 'NULL AS score';
    const orderBy = relevance
      ? 'ORDER BY score DESC, m.published_at DESC, m.id DESC'
      : 'ORDER BY m.published_at DESC, m.id DESC';

    const sql = `
      SELECT r.author_signature AS authorSignature,
             c.id AS channelId,
             c.title AS channelTitle,
             c.username AS channelUsername,
             c.updated_at AS channelUpdatedAt,
             r.content_kind AS contentKind,
             r.entities_json AS entitiesJson,
             r.html AS html,
             r.media_group_id AS mediaGroupId,
             m.id AS messageId,
             m.published_at AS publishedAt,
             r.id AS revisionId,
             r.revision_number AS revisionNumber,
             m.telegram_message_id AS telegramMessageId,
             r.text AS text,
             m.updated_at AS updatedAt,
             ${scoreSelect}
      FROM messages m
      JOIN channels c ON c.id = m.channel_id
      JOIN message_revisions r ON r.message_id = m.id
        AND r.revision_number = m.current_revision_number
      ${ftsJoin}
      WHERE ${conditions.join(' AND ')}
      ${orderBy}
      LIMIT ?
    `;
    params.push(options.limit + 1);
    const rows = this.db.prepare(sql).all(...params) as SearchRow[];

    const hasMore = rows.length > options.limit;
    const pageRows = rows.slice(0, options.limit);
    const messages = this.attachMedia(pageRows);
    const items: MessageSearchItem[] = messages.map((message, index) => {
      const row = pageRows[index];
      const score = relevance && row?.score !== null && row?.score !== undefined
        ? Number(row.score)
        : null;
      return {
        match: {
          score,
          snippet: messageSearchSnippet(row?.text ?? '', options.query),
        },
        message,
      };
    });
    const last = pageRows.at(-1);
    const queryHash = messageSearchQueryHash(options);
    return {
      items,
      mode: short ? 'short_substring' : 'trigram',
      nextCursor:
        hasMore && last
          ? {
              messageId: last.messageId,
              publishedAt: last.publishedAt,
              queryHash,
              score:
                relevance && last.score !== null && last.score !== undefined
                  ? Number(last.score)
                  : null,
              snapshotAt,
            }
          : null,
    };
  }

  private contextReference(row: ContextRow): MessageContextReference {
    return {
      channelId: row.channelId,
      id: row.id,
      preview: messagePreview(row.text),
      publishedAt: row.publishedAt,
    };
  }

  private publicMessage(row: MessageRow, media: PublicMedia[]): PublicMessage {
    return {
      authorSignature: row.authorSignature,
      channel: {
        id: row.channelId,
        title: row.channelTitle,
        username: row.channelUsername,
      },
      content: {
        entities: parseEntities(row.entitiesJson),
        html: row.html,
        kind: row.contentKind,
        text: row.text,
      },
      id: row.messageId,
      media,
      mediaGroupId: row.mediaGroupId,
      publishedAt: row.publishedAt,
      revision: row.revisionNumber,
      sourceUrl: sourceUrl(row.channelUsername, row.telegramMessageId),
    };
  }

  private publicMedia(row: MediaRow): PublicMedia {
    const enabled = this.options.mediaEnabled;
    const cacheStatus = enabled ? row.cache_status : 'unavailable';
    let originalUrl: string | null = null;
    if (enabled && row.cache_status === 'ready' && row.storage_key) {
      originalUrl = this.options.mediaPublicBaseUrl
        ? joinPublicUrl(this.options.mediaPublicBaseUrl, row.storage_key)
        : `/api/v1/media/${row.id}`;
    }
    return {
      cacheStatus,
      duration: row.duration,
      fileName: row.file_name,
      fileSize: row.file_size,
      height: row.height,
      id: row.id,
      kind: row.kind as NormalizedMediaKind,
      mimeType: row.mime_type,
      originalUrl,
      thumbnailUrl: null,
      width: row.width,
    };
  }

  private attachMedia(rows: MessageRow[]): PublicMessage[] {
    if (rows.length === 0) {
      return [];
    }
    const revisionIds = [...new Set(rows.map((row) => row.revisionId))];
    const placeholders = revisionIds.map(() => '?').join(', ');
    const mediaRows = this.db
      .prepare(
        `SELECT * FROM message_media WHERE revision_id IN (${placeholders})
         ORDER BY position ASC, id ASC`,
      )
      .all(...revisionIds) as MediaRow[];

    const mediaByRevision = new Map<string, PublicMedia[]>();
    for (const mediaRow of mediaRows) {
      const list = mediaByRevision.get(mediaRow.revision_id) ?? [];
      list.push(this.publicMedia(mediaRow));
      mediaByRevision.set(mediaRow.revision_id, list);
    }

    return rows.map((row) => this.publicMessage(row, mediaByRevision.get(row.revisionId) ?? []));
  }
}

