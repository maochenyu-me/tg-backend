import type { Message, MessageEntity } from 'grammy/types';
import { normalizeMessageEntity } from './normalize.js';
import type { NormalizedMessageEntity } from './types.js';

/**
 * How a discussion-group comment refers to the channel post (or parent
 * comment) it belongs to.
 *
 * - `automatic_forward`: replying directly to the auto-forwarded channel post;
 *   `telegramMessageId` is the post id inside the channel.
 * - `comment`: replying to another comment; `telegramMessageId` is the
 *   comment's message id inside the discussion group.
 */
export type CommentReplyReference =
  | { kind: 'automatic_forward'; telegramMessageId: string }
  | { kind: 'comment'; telegramMessageId: string };

export interface ParsedDiscussionComment {
  authorName: string;
  authorUserId: string | null;
  authorUsername: string | null;
  chatId: string;
  editedAt: string | null;
  entities: NormalizedMessageEntity[];
  publishedAt: string;
  replyTo: CommentReplyReference;
  telegramMessageId: string;
  text: string;
}

export interface ParsedDiscussionEdit {
  chatId: string;
  editedAt: string | null;
  entities: NormalizedMessageEntity[];
  telegramMessageId: string;
  text: string;
}

/** Auto-forwarded channel posts appear in the discussion group as messages. */
export function isAutomaticForward(message: Pick<Message, 'is_automatic_forward'>): boolean {
  return message.is_automatic_forward === true;
}

function messageText(message: Pick<Message, 'text' | 'caption'>): string {
  return message.text ?? message.caption ?? '';
}

function messageEntities(
  message: Pick<Message, 'text' | 'entities' | 'caption' | 'caption_entities'>,
): NormalizedMessageEntity[] {
  const entities: MessageEntity[] | undefined =
    message.text !== undefined ? message.entities : message.caption_entities;
  return (entities ?? []).map(normalizeMessageEntity);
}

function commentAuthor(message: Message): {
  authorName: string;
  authorUserId: string | null;
  authorUsername: string | null;
} {
  // Anonymous admins post on behalf of the group: Telegram sends a service bot
  // in `from` (GroupAnonymousBot / Channel_Bot) plus the real identity in
  // `sender_chat`, which is what t.me shows as the author name.
  if (message.sender_chat && (!message.from || message.from.is_bot === true)) {
    return {
      authorName: message.sender_chat.title ?? 'Anonymous',
      authorUserId: null,
      authorUsername: null,
    };
  }
  if (message.from) {
    const fullName = [message.from.first_name, message.from.last_name]
      .filter((part): part is string => typeof part === 'string' && part.length > 0)
      .join(' ')
      .trim();
    return {
      authorName: fullName || message.from.username || `User ${message.from.id}`,
      authorUserId: String(message.from.id),
      authorUsername: message.from.username ?? null,
    };
  }
  if (message.sender_chat) {
    return {
      authorName: message.sender_chat.title ?? 'Anonymous',
      authorUserId: null,
      authorUsername: null,
    };
  }
  return { authorName: 'Anonymous', authorUserId: null, authorUsername: null };
}

function replyReference(message: Message): CommentReplyReference | null {
  const reply = message.reply_to_message;
  if (!reply) {
    return null;
  }
  if (reply.is_automatic_forward === true) {
    const origin = reply.forward_origin;
    if (!origin || origin.type !== 'channel') {
      return null;
    }
    return { kind: 'automatic_forward', telegramMessageId: String(origin.message_id) };
  }
  return { kind: 'comment', telegramMessageId: String(reply.message_id) };
}

/**
 * Parses a discussion-group message into a comment. Returns null for
 * auto-forwarded channel posts (they are not comments) and for messages that
 * do not reply to anything we can attribute to a channel post.
 */
export function parseDiscussionComment(message: Message): ParsedDiscussionComment | null {
  if (isAutomaticForward(message)) {
    return null;
  }
  const replyTo = replyReference(message);
  if (replyTo === null) {
    return null;
  }
  const author = commentAuthor(message);
  return {
    ...author,
    chatId: BigInt(message.chat.id).toString(),
    editedAt: message.edit_date === undefined ? null : new Date(message.edit_date * 1_000).toISOString(),
    entities: messageEntities(message),
    publishedAt: new Date(message.date * 1_000).toISOString(),
    replyTo,
    telegramMessageId: String(message.message_id),
    text: messageText(message),
  };
}

/** Parses an `edited_message` from the discussion group. */
export function parseDiscussionEdit(message: Message): ParsedDiscussionEdit {
  return {
    chatId: BigInt(message.chat.id).toString(),
    editedAt:
      message.edit_date === undefined
        ? new Date(message.date * 1_000).toISOString()
        : new Date(message.edit_date * 1_000).toISOString(),
    entities: messageEntities(message),
    telegramMessageId: String(message.message_id),
    text: messageText(message),
  };
}
