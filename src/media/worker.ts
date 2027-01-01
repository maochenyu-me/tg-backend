import { createHash } from 'node:crypto';
import { DEFAULT_FILE_MAX_BYTES, DEFAULT_PHOTO_MAX_BYTES } from '../config.js';
import type { Db } from '../db/database.js';
import type { TelegramApi } from '../telegram/api.js';
import { abortableSleep, safeErrorMessage } from '../util.js';
import type { MediaStorage } from './s3.js';

export const MAX_MEDIA_ATTEMPTS = 3;
const MEDIA_RETRY_DELAY_MS = 30_000;

export interface MediaWorkerOptions {
  api: TelegramApi;
  db: Db;
  log?: (message: string) => void;
  storage: MediaStorage;
}

export type MediaProcessingResult = 'failed' | 'idle' | 'processed';

interface PendingMediaRow {
  attempts: number;
  fileId: string | null;
  id: string;
  kind: string;
  mimeType: string | null;
}

class PermanentMediaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermanentMediaError';
  }
}

function normalizeContentType(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }
  const type = value.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return /^(image|video|audio)\/[a-z0-9.+-]+$/u.test(type) ? type : null;
}

function fallbackContentType(kind: string): string {
  if (kind === 'photo') {
    return 'image/jpeg';
  }
  if (kind === 'video' || kind === 'animation') {
    return 'video/mp4';
  }
  return 'application/octet-stream';
}

export async function processNextMedia(
  options: MediaWorkerOptions,
): Promise<MediaProcessingResult> {
  const { api, db, storage } = options;
  const now = new Date().toISOString();
  const row = db
    .prepare(
      `SELECT id, telegram_file_id AS fileId, kind, mime_type AS mimeType, attempts
       FROM message_media
       WHERE cache_status = 'pending'
         AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
       ORDER BY created_at ASC, id ASC
       LIMIT 1`,
    )
    .get(now) as PendingMediaRow | undefined;

  if (!row) {
    return 'idle';
  }

  try {
    if (!row.fileId) {
      throw new PermanentMediaError('Telegram file id is missing');
    }
    const limit = row.kind === 'photo' ? DEFAULT_PHOTO_MAX_BYTES : DEFAULT_FILE_MAX_BYTES;
    const file = await api.getFile(row.fileId);
    if (typeof file.file_size === 'number' && file.file_size > limit) {
      throw new PermanentMediaError('Telegram file exceeds the size limit');
    }
    if (!file.file_path) {
      throw new PermanentMediaError('Telegram did not return a file path');
    }

    const response = await api.downloadFile(file.file_path);
    if (!response.ok) {
      throw new Error(`Telegram file download failed with HTTP ${response.status}`);
    }
    const buffer = new Uint8Array(await response.arrayBuffer());
    if (buffer.byteLength === 0) {
      throw new PermanentMediaError('Telegram returned an empty file');
    }
    if (buffer.byteLength > limit) {
      throw new PermanentMediaError('Telegram file exceeds the size limit');
    }

    const sha256 = createHash('sha256').update(buffer).digest('hex');
    const contentType =
      normalizeContentType(row.mimeType) ??
      normalizeContentType(response.headers.get('content-type')) ??
      fallbackContentType(row.kind);
    const key = storage.objectKey(sha256);
    await storage.put(key, buffer, contentType);

    db.prepare(
      `UPDATE message_media
       SET cache_status = 'ready', storage_key = ?, content_type = ?, sha256 = ?,
           byte_length = ?, last_error = NULL, next_attempt_at = NULL, updated_at = ?
       WHERE id = ?`,
    ).run(key, contentType, sha256, buffer.byteLength, new Date().toISOString(), row.id);
    return 'processed';
  } catch (error) {
    const attempts = row.attempts + 1;
    const message = safeErrorMessage(error);
    const permanent = error instanceof PermanentMediaError;
    if (permanent || attempts >= MAX_MEDIA_ATTEMPTS) {
      db.prepare(
        `UPDATE message_media
         SET cache_status = 'unavailable', attempts = ?, last_error = ?, next_attempt_at = NULL,
             updated_at = ?
         WHERE id = ?`,
      ).run(attempts, message, new Date().toISOString(), row.id);
    } else {
      const nextAttemptAt = new Date(Date.now() + MEDIA_RETRY_DELAY_MS * attempts).toISOString();
      db.prepare(
        `UPDATE message_media
         SET attempts = ?, last_error = ?, next_attempt_at = ?, updated_at = ?
         WHERE id = ?`,
      ).run(attempts, message, nextAttemptAt, new Date().toISOString(), row.id);
    }
    options.log?.(`media ${row.id} failed (attempt ${attempts}): ${message}`);
    return 'failed';
  }
}

export class MediaWorker {
  constructor(private readonly options: MediaWorkerOptions) {}

  async run(signal: AbortSignal, idleDelayMs = 1_000): Promise<void> {
    while (!signal.aborted) {
      let result: MediaProcessingResult = 'idle';
      try {
        result = await processNextMedia(this.options);
      } catch (error) {
        this.options.log?.(`media worker error: ${safeErrorMessage(error)}`);
      }
      if (result === 'idle') {
        try {
          await abortableSleep(idleDelayMs, signal);
        } catch {
          return;
        }
      }
    }
  }
}
