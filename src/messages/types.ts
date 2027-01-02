import type { CommentCursor, LatestMessageCursor, MessageCursor } from '../http/cursor.js';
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

export type PublicReactionType = 'emoji' | 'custom_emoji' | 'paid';

export interface PublicReaction {
  count: number;
  customEmojiId: string | null;
  customEmojiUrl: string | null;
  emoji: string | null;
  type: PublicReactionType;
}

export interface PublicComment {
  author: {
    name: string;
    userId: string | null;
    username: string | null;
  };
  editedAt: string | null;
  html: string | null;
  id: string;
  publishedAt: string;
  replyTo: { authorName: string; id: string } | null;
  text: string;
}

export interface CommentPage {
  items: PublicComment[];
  nextCursor: CommentCursor | null;
}

export interface CommentListOptions {
  cursor?: CommentCursor;
  limit: number;
}

export interface PublicMessage {
  authorSignature: string | null;
  channel: PublicChannel;
  commentCount: number;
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
  reactions: PublicReaction[];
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
  listComments(messageId: string, options: CommentListOptions): Promise<CommentPage | null>;
  listLatestMessages(options: LatestMessageListOptions): Promise<LatestMessagePage>;
  listMessages(channelId: string, options: MessageListOptions): Promise<MessagePage | null>;
}

export interface MessageDiscoveryReader {
  getFeed(channelId?: string): Promise<MessageFeed | null>;
  searchMessages(options: MessageSearchOptions): Promise<MessageSearchPage | null>;
}
