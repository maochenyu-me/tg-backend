import { Api } from 'grammy';
import type { ChatFullInfo, ChatMember, File, Update, UserFromGetMe } from 'grammy/types';

export type TelegramUpdateKind = Exclude<keyof Update, 'update_id'>;

export interface TelegramGetUpdatesOptions {
  allowed_updates: ReadonlyArray<TelegramUpdateKind>;
  limit: number;
  offset?: number;
  timeout: number;
}

export interface TelegramApi {
  downloadFile(filePath: string): Promise<Response>;
  getChat(chatId: number | string): Promise<ChatFullInfo>;
  getChatMember(chatId: number | string, userId: number): Promise<ChatMember>;
  getFile(fileId: string): Promise<File>;
  getMe(): Promise<UserFromGetMe>;
  getUpdates(options: TelegramGetUpdatesOptions): Promise<Update[]>;
}

export class GrammyTelegramApi implements TelegramApi {
  private readonly api: Api;
  private readonly fileBase: string;

  constructor(token: string, options: { apiRoot?: string } = {}) {
    this.api = new Api(token, options.apiRoot ? { apiRoot: options.apiRoot } : {});
    const apiRoot = options.apiRoot
      ? options.apiRoot.replace(/\/+$/u, '')
      : 'https://api.telegram.org';
    this.fileBase = `${apiRoot}/file/bot${token}`;
  }

  getChat(chatId: number | string): Promise<ChatFullInfo> {
    return this.api.getChat(chatId);
  }

  getChatMember(chatId: number | string, userId: number): Promise<ChatMember> {
    return this.api.getChatMember(chatId, userId);
  }

  getFile(fileId: string): Promise<File> {
    return this.api.getFile(fileId);
  }

  getMe(): Promise<UserFromGetMe> {
    return this.api.getMe();
  }

  getUpdates(options: TelegramGetUpdatesOptions): Promise<Update[]> {
    return this.api.getUpdates(options);
  }

  downloadFile(filePath: string): Promise<Response> {
    return fetch(`${this.fileBase}/${filePath}`);
  }
}

export function telegramIdAsNumber(id: bigint): number {
  const value = Number(id);
  if (!Number.isSafeInteger(value)) {
    throw new Error('Telegram ID is outside the JavaScript safe integer range');
  }
  return value;
}
