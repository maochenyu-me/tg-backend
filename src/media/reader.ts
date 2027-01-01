import type { Db } from '../db/database.js';
import type { MediaByteRange } from './http-range.js';
import type { MediaStorage } from './s3.js';

export interface PublicMediaHandle {
  byteLength: number;
  contentType: string;
  etag: string;
  open(range: MediaByteRange | null): Promise<ReadableStream<Uint8Array> | null>;
  variant: 'original';
}

export interface PublicMediaReader {
  stat(id: string): Promise<PublicMediaHandle | null>;
}

interface ReadyMediaRow {
  byteLength: number;
  contentType: string;
  sha256: string;
  storageKey: string;
}

export class S3PublicMediaReader implements PublicMediaReader {
  constructor(
    private readonly db: Db,
    private readonly storage: MediaStorage,
  ) {}

  async stat(id: string): Promise<PublicMediaHandle | null> {
    const row = this.db
      .prepare(
        `SELECT mm.byte_length AS byteLength,
                mm.content_type AS contentType,
                mm.sha256 AS sha256,
                mm.storage_key AS storageKey
         FROM message_media mm
         JOIN message_revisions r ON r.id = mm.revision_id
         JOIN messages m ON m.id = r.message_id
         WHERE mm.id = ?
           AND r.revision_number = m.current_revision_number
           AND m.tombstoned_at IS NULL
           AND mm.cache_status = 'ready'
         LIMIT 1`,
      )
      .get(id) as ReadyMediaRow | undefined;
    if (
      !row ||
      !row.storageKey ||
      !row.sha256 ||
      !row.contentType ||
      row.byteLength === null ||
      row.byteLength === undefined
    ) {
      return null;
    }

    const storage = this.storage;
    const { byteLength, contentType, sha256, storageKey } = row;
    return {
      byteLength,
      contentType,
      etag: `"${sha256}"`,
      variant: 'original',
      async open(range: MediaByteRange | null): Promise<ReadableStream<Uint8Array> | null> {
        const response = await storage.get(
          storageKey,
          range ? `bytes=${range.start}-${range.end}` : undefined,
        );
        const body = response.Body as
          | { transformToWebStream(): ReadableStream<Uint8Array> }
          | undefined;
        return body ? body.transformToWebStream() : null;
      },
    };
  }
}
