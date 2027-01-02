import { createHash } from 'node:crypto';

export const EMOJI_ID_PATTERN = /^\d{1,32}$/u;

export interface EmojiAsset {
  body: Uint8Array<ArrayBuffer>;
  contentType: string;
  etag: string;
}

export interface EmojiReader {
  get(id: string): Promise<EmojiAsset | null>;
}

export function telegramEmojiUrl(id: string): string {
  return `https://t.me/i/emoji/${id}.webp`;
}

export interface HttpEmojiReaderOptions {
  fetchImpl?: typeof fetch;
  maxEntries?: number;
  negativeTtlMs?: number;
  now?: () => number;
  timeoutMs?: number;
  ttlMs?: number;
  url?: (id: string) => string;
}

interface CacheEntry {
  asset: EmojiAsset | null;
  expiresAt: number;
}

/**
 * Fetches Telegram custom emoji images (t.me/i/emoji/<id>.webp) with a small
 * in-memory cache (positive and negative). Telegram is only reachable from the
 * server, so the API proxies these images for clients.
 */
export class HttpEmojiReader implements EmojiReader {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly fetchImpl: typeof fetch;
  private readonly maxEntries: number;
  private readonly negativeTtlMs: number;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly ttlMs: number;
  private readonly url: (id: string) => string;

  constructor(options: HttpEmojiReaderOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.maxEntries = options.maxEntries ?? 512;
    this.negativeTtlMs = options.negativeTtlMs ?? 5 * 60_000;
    this.now = options.now ?? Date.now;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.ttlMs = options.ttlMs ?? 24 * 60 * 60_000;
    this.url = options.url ?? telegramEmojiUrl;
  }

  async get(id: string): Promise<EmojiAsset | null> {
    if (!EMOJI_ID_PATTERN.test(id)) {
      return null;
    }
    const now = this.now();
    const cached = this.cache.get(id);
    if (cached) {
      if (cached.expiresAt > now) {
        return cached.asset;
      }
      this.cache.delete(id);
    }

    const asset = await this.load(id);
    this.store(id, { asset, expiresAt: now + (asset ? this.ttlMs : this.negativeTtlMs) });
    return asset;
  }

  private async load(id: string): Promise<EmojiAsset | null> {
    try {
      const response = await this.fetchImpl(this.url(id), {
        headers: { accept: 'image/webp,image/*;q=0.8' },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) {
        return null;
      }
      const contentType = (response.headers.get('content-type') ?? '')
        .split(';', 1)[0]
        ?.trim()
        .toLowerCase();
      if (!contentType || !contentType.startsWith('image/')) {
        return null;
      }
      const body = new Uint8Array(await response.arrayBuffer());
      if (body.byteLength === 0) {
        return null;
      }
      const etag = `"${createHash('sha256').update(body).digest('hex')}"`;
      // t.me redirects to a CDN that labels the WebP bytes as image/jpeg;
      // browsers decode by content, so always advertise the real WebP type.
      return { body, contentType: 'image/webp', etag };
    } catch {
      return null;
    }
  }

  private store(id: string, entry: CacheEntry): void {
    if (this.cache.size >= this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) {
        this.cache.delete(oldest);
      }
    }
    this.cache.set(id, entry);
  }
}
