import type { Message, MessageEntity, ReactionCount, Update } from 'grammy/types';

export const CHANNEL_CHAT_ID_NUMBER = -1_001_234_567_890;
export const DISCUSSION_CHAT_ID = -1_004_444_444_444;

export function discussionChat() {
  return {
    id: DISCUSSION_CHAT_ID,
    title: 'Koharu Discussion',
    type: 'supergroup' as const,
    username: 'koharu_chat',
  };
}

function channelChat() {
  return {
    id: CHANNEL_CHAT_ID_NUMBER,
    title: 'Koharu Test Channel',
    type: 'channel' as const,
    username: 'koharu_test',
  };
}

export function channelOrigin(postMessageId: number) {
  return {
    type: 'channel' as const,
    date: 1_751_300_000,
    chat: channelChat(),
    message_id: postMessageId,
  };
}

export interface CommentFixtureOptions {
  date?: number;
  editDate?: number;
  entities?: MessageEntity[];
  from?:
    | { first_name: string; id: number; is_bot?: boolean; last_name?: string; username?: string }
    | null;
  messageId?: number;
  parentCommentMessageId?: number;
  postMessageId?: number;
  senderChat?: { id: number; title: string; type: 'channel' | 'supergroup' };
  text?: string;
}

function autoForwardMessage(postMessageId: number): Record<string, unknown> {
  return {
    chat: discussionChat(),
    date: 1_751_300_010,
    forward_origin: channelOrigin(postMessageId),
    is_automatic_forward: true,
    message_id: 9_001,
  };
}

function parentCommentMessage(parentMessageId: number): Record<string, unknown> {
  return {
    chat: discussionChat(),
    date: 1_767_288_500,
    from: { first_name: 'Other', id: 222, is_bot: false, username: 'other' },
    message_id: parentMessageId,
    text: 'parent comment',
  };
}

/** The auto-forwarded copy of a channel post that appears in the discussion group. */
export function autoForwardPost(postMessageId = 42, messageId = 9_001): Message {
  const message: Record<string, unknown> = {
    chat: discussionChat(),
    date: 1_751_300_010,
    forward_origin: channelOrigin(postMessageId),
    is_automatic_forward: true,
    message_id: messageId,
  };
  return message as unknown as Message;
}

/** A discussion-group comment: replies to the post (default) or to a parent comment. */
export function discussionComment(options: CommentFixtureOptions = {}): Message {
  const base: Record<string, unknown> = {
    chat: discussionChat(),
    date: options.date ?? 1_767_288_600,
    message_id: options.messageId ?? 501,
    text: options.text ?? '好耶',
  };
  if (options.from !== null) {
    base.from = {
      first_name: 'Kemiao',
      id: 111,
      is_bot: false,
      ...options.from,
    };
  }
  if (options.senderChat) {
    base.sender_chat = options.senderChat;
  }
  if (options.editDate !== undefined) {
    base.edit_date = options.editDate;
  }
  if (options.entities) {
    base.entities = options.entities;
  }
  base.reply_to_message =
    options.parentCommentMessageId !== undefined
      ? parentCommentMessage(options.parentCommentMessageId)
      : autoForwardMessage(options.postMessageId ?? 42);
  return base as unknown as Message;
}

export function messageUpdate(updateId: number, message: Message): Update {
  return { message, update_id: updateId } as unknown as Update;
}

export function editedMessageUpdate(updateId: number, message: Message): Update {
  return { edited_message: message, update_id: updateId } as unknown as Update;
}

export function reactionCountUpdate(
  updateId: number,
  messageId: number,
  reactions: ReactionCount[],
  options: { chatId?: number; date?: number } = {},
): Update {
  return {
    message_reaction_count: {
      chat: {
        id: options.chatId ?? CHANNEL_CHAT_ID_NUMBER,
        title: 'Koharu Test Channel',
        type: 'channel',
      },
      date: options.date ?? 1_767_288_700,
      message_id: messageId,
      reactions,
    },
    update_id: updateId,
  } as unknown as Update;
}

export function emojiReaction(emoji: string, totalCount: number): ReactionCount {
  return { total_count: totalCount, type: { emoji, type: 'emoji' } as ReactionCount['type'] };
}

export function customEmojiReaction(customEmojiId: string, totalCount: number): ReactionCount {
  return {
    total_count: totalCount,
    type: { custom_emoji_id: customEmojiId, type: 'custom_emoji' },
  };
}

export function paidReaction(totalCount: number): ReactionCount {
  return { total_count: totalCount, type: { type: 'paid' } };
}
