import type { LatestMessageCursor, MessageCursor } from '../http/cursor.js';
import type { NormalizedMediaKind, NormalizedMessageEntity } from '../telegram/types.js';
import type { MessageFeed } from './rss.js';
import type { MessageSearchOptions, MessageSearchPage } from './search.js';

export interface PublicChannel {
  id: string;
  title: string;
  username: string | null;
}

export interface PublicMedia {
  cacheStatus: 'pending' | 'ready' | 'unavailable';
  duration: number | null;
  fileName: string | null;
  fileSize: string | null;
  height: number | null;
  id: string;
  kind: NormalizedMediaKind;
  mimeType: string | null;
  originalUrl: string | null;
  thumbnailUrl: string | null;
  width: number | null;
}

export interface PublicMessage {
  authorSignature: string | null;
  channel: PublicChannel;
  content: {
    entities: NormalizedMessageEntity[];
    html: string | null;
    kind: 'caption' | 'none' | 'text';
    text: string | null;
  };
  id: string;
  media: PublicMedia[];
  mediaGroupId: string | null;
  publishedAt: string;
  revision: number;
  sourceUrl: string | null;
}

export interface MessagePage {
  items: PublicMessage[];
  nextCursor: MessageCursor | null;
}

export interface LatestMessagePage {
  items: PublicMessage[];
  nextCursor: LatestMessageCursor | null;
}

export interface LatestMessageListOptions {
  channelIds: readonly string[];
  cursor?: LatestMessageCursor;
  limit: number;
}

export interface MessageContextReference {
  channelId: string;
  id: string;
  preview: string | null;
  publishedAt: string;
}

export interface MessageContext {
  message: PublicMessage;
  newer: MessageContextReference | null;
  older: MessageContextReference | null;
}

export interface MessageListOptions {
  cursor?: MessageCursor;
  limit: number;
}

export interface MessageReader {
  getMessageContext(id: string): Promise<MessageContext | null>;
  getMessage(id: string): Promise<PublicMessage | null>;
  listChannels(): Promise<PublicChannel[]>;
  listLatestMessages(options: LatestMessageListOptions): Promise<LatestMessagePage>;
  listMessages(channelId: string, options: MessageListOptions): Promise<MessagePage | null>;
}

export interface MessageDiscoveryReader {
  getFeed(channelId?: string): Promise<MessageFeed | null>;
  searchMessages(options: MessageSearchOptions): Promise<MessageSearchPage | null>;
}
