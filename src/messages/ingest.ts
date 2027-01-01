import { randomUUID } from 'node:crypto';
import { DEFAULT_FILE_MAX_BYTES, DEFAULT_PHOTO_MAX_BYTES } from '../config.js';
import type { Db } from '../db/database.js';
import type { NormalizedChannelPost, NormalizedMedia } from '../telegram/types.js';
import { CURRENT_RENDERER_VERSION, renderTelegramMessage } from './renderer.js';

const CACHEABLE_MEDIA_KINDS = new Set(['photo', 'animation', 'video']);

export interface IngestOptions {
  mediaEnabled: boolean;
}

export type IngestOutcome =
  | { kind: 'skipped' }
  | {
      channelId: string;
      created: boolean;
      createdRevision: boolean;
      kind: 'ingested';
      messageId: string;
      revisionNumber: number;
    };

interface ChannelIdentityRow {
  enabled: number;
  id: string;
  title: string;
  username: string | null;
}

interface MessageIdentityRow {
  current_revision_number: number;
  id: string;
}

interface CurrentRevisionRow {
  edited_at: string | null;
  id: string;
}

interface ReusableMediaRow {
  byte_length: number;
  content_type: string;
  sha256: string;
  storage_key: string;
}

function mediaSizeLimit(kind: NormalizedMedia['kind']): number {
  return kind === 'photo' ? DEFAULT_PHOTO_MAX_BYTES : DEFAULT_FILE_MAX_BYTES;
}

function insertRevisionMedia(
  db: Db,
  revisionId: string,
  messageId: string,
  mediaList: readonly NormalizedMedia[],
  options: IngestOptions,
  now: string,
): void {
  if (mediaList.length === 0) {
    return;
  }
  const insert = db.prepare(
    `INSERT INTO message_media (
       id, revision_id, position, kind, telegram_file_id, telegram_file_unique_id,
       mime_type, file_size, width, height, duration, file_name,
       cache_status, storage_key, content_type, sha256, byte_length,
       created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const findReusable = db.prepare(
    `SELECT mm.storage_key, mm.content_type, mm.sha256, mm.byte_length
     FROM message_media mm
     JOIN message_revisions r ON r.id = mm.revision_id
     WHERE r.message_id = ?
       AND mm.telegram_file_unique_id = ?
       AND mm.kind = ?
       AND mm.cache_status = 'ready'
     ORDER BY r.revision_number DESC
     LIMIT 1`,
  );

  mediaList.forEach((media, index) => {
    const id = randomUUID();
    let cacheStatus: 'pending' | 'ready' | 'unavailable' = 'unavailable';
    let reusable: ReusableMediaRow | undefined;

    if (options.mediaEnabled && CACHEABLE_MEDIA_KINDS.has(media.kind)) {
      const limit = mediaSizeLimit(media.kind);
      if (media.fileSize !== null && media.fileSize > BigInt(limit)) {
        cacheStatus = 'unavailable';
      } else {
        reusable = findReusable.get(messageId, media.fileUniqueId, media.kind) as
          | ReusableMediaRow
          | undefined;
        cacheStatus = reusable ? 'ready' : 'pending';
      }
    }

    insert.run(
      id,
      revisionId,
      index,
      media.kind,
      media.fileId,
      media.fileUniqueId,
      media.mimeType,
      media.fileSize === null ? null : media.fileSize.toString(),
      media.width,
      media.height,
      media.duration,
      media.fileName,
      cacheStatus,
      reusable?.storage_key ?? null,
      reusable?.content_type ?? null,
      reusable?.sha256 ?? null,
      reusable?.byte_length ?? null,
      now,
      now,
    );
  });
}

function insertRevision(
  db: Db,
  messageId: string,
  revisionNumber: number,
  post: NormalizedChannelPost,
  options: IngestOptions,
  now: string,
): string {
  const revisionId = randomUUID();
  const { message } = post;
  const html =
    message.text === null ? null : renderTelegramMessage(message.text, message.entities);

  const info = db
    .prepare(
      `INSERT INTO message_revisions (
         id, message_id, revision_number, content_kind, text, entities_json, html,
         renderer_version, author_signature, edited_at, media_group_id, source_update_id, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      revisionId,
      messageId,
      revisionNumber,
      message.contentKind,
      message.text,
      JSON.stringify(message.entities),
      html,
      CURRENT_RENDERER_VERSION,
      message.authorSignature,
      message.editedAt === null ? null : message.editedAt.toISOString(),
      message.mediaGroupId,
      post.telegramUpdateId.toString(),
      now,
    );

  if (message.text !== null) {
    db.prepare('INSERT INTO message_revisions_fts (rowid, text) VALUES (?, ?)').run(
      info.lastInsertRowid,
      message.text,
    );
  }

  insertRevisionMedia(db, revisionId, messageId, post.media, options, now);
  return revisionId;
}

function ingestInTransaction(db: Db, post: NormalizedChannelPost, options: IngestOptions): IngestOutcome {
  const now = new Date().toISOString();
  const chatId = post.channel.telegramChatId.toString();
  const channel = db
    .prepare('SELECT id, title, username, enabled FROM channels WHERE telegram_chat_id = ?')
    .get(chatId) as ChannelIdentityRow | undefined;

  if (!channel) {
    throw new Error(`Telegram channel ${chatId} is not in the allowlist`);
  }
  if (!channel.enabled) {
    return { kind: 'skipped' };
  }

  if (channel.title !== post.channel.title || channel.username !== post.channel.username) {
    db.prepare('UPDATE channels SET title = ?, username = ?, updated_at = ? WHERE id = ?').run(
      post.channel.title,
      post.channel.username,
      now,
      channel.id,
    );
  }

  const telegramMessageId = post.message.telegramMessageId.toString();
  const existing = db
    .prepare(
      'SELECT id, current_revision_number FROM messages WHERE channel_id = ? AND telegram_message_id = ?',
    )
    .get(channel.id, telegramMessageId) as MessageIdentityRow | undefined;

  if (existing) {
    if (post.updateType === 'channel_post') {
      return {
        channelId: channel.id,
        created: false,
        createdRevision: false,
        kind: 'ingested',
        messageId: existing.id,
        revisionNumber: existing.current_revision_number,
      };
    }

    const currentRevision = db
      .prepare(
        'SELECT id, edited_at FROM message_revisions WHERE message_id = ? AND revision_number = ?',
      )
      .get(existing.id, existing.current_revision_number) as CurrentRevisionRow;
    const editedAt = post.message.editedAt === null ? null : post.message.editedAt.toISOString();
    if (
      editedAt !== null &&
      currentRevision.edited_at !== null &&
      editedAt <= currentRevision.edited_at
    ) {
      return {
        channelId: channel.id,
        created: false,
        createdRevision: false,
        kind: 'ingested',
        messageId: existing.id,
        revisionNumber: existing.current_revision_number,
      };
    }

    const revisionNumber = existing.current_revision_number + 1;
    insertRevision(db, existing.id, revisionNumber, post, options, now);
    db.prepare(
      `UPDATE messages
       SET current_revision_number = ?, media_group_id = ?, updated_at = ?
       WHERE id = ?`,
    ).run(revisionNumber, post.message.mediaGroupId, now, existing.id);
    return {
      channelId: channel.id,
      created: false,
      createdRevision: true,
      kind: 'ingested',
      messageId: existing.id,
      revisionNumber,
    };
  }

  const messageId = randomUUID();
  db.prepare(
    `INSERT INTO messages (
       id, channel_id, telegram_message_id, published_at, current_revision_number,
       media_group_id, created_at, updated_at
     ) VALUES (?, ?, ?, ?, 1, ?, ?, ?)`,
  ).run(
    messageId,
    channel.id,
    telegramMessageId,
    post.message.publishedAt.toISOString(),
    post.message.mediaGroupId,
    now,
    now,
  );
  insertRevision(db, messageId, 1, post, options, now);

  return {
    channelId: channel.id,
    created: true,
    createdRevision: true,
    kind: 'ingested',
    messageId,
    revisionNumber: 1,
  };
}

export function ingestChannelPost(
  db: Db,
  post: NormalizedChannelPost,
  options: IngestOptions,
): IngestOutcome {
  return db.transaction(() => ingestInTransaction(db, post, options))();
}
