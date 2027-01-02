import type { Db } from '../db/database.js';
import { SCHEMA_VERSION } from '../db/migrations.js';
import { getMeta, TELEGRAM_BOT_ID_KEY } from '../db/meta.js';
import type { MediaStorage } from '../media/s3.js';
import { type TelegramApi, telegramIdAsNumber } from '../telegram/api.js';
import { safeErrorMessage } from '../util.js';

export interface DoctorCheck {
  critical: boolean;
  detail: string;
  name: string;
  ok: boolean;
}

export interface DoctorOptions {
  api: TelegramApi;
  databasePath: string;
  db: Db;
  storage: MediaStorage | null;
}

interface EnabledChannelRow {
  linkedChatId: string | null;
  telegramChatId: string;
  title: string;
}

export async function runDoctor(options: DoctorOptions): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];

  const schemaVersion = options.db.pragma('user_version', { simple: true }) as number;
  checks.push({
    critical: true,
    detail: `${options.databasePath} (schema v${schemaVersion}, expected v${SCHEMA_VERSION})`,
    name: 'database',
    ok: schemaVersion === SCHEMA_VERSION,
  });

  let botId: bigint | null = null;
  try {
    const bot = await options.api.getMe();
    botId = BigInt(bot.id);
    checks.push({
      critical: true,
      detail: `@${bot.username ?? 'unknown'} (id ${bot.id.toString()})`,
      name: 'telegram bot',
      ok: true,
    });
  } catch (error) {
    checks.push({
      critical: true,
      detail: safeErrorMessage(error),
      name: 'telegram bot',
      ok: false,
    });
  }

  if (botId !== null) {
    const bound = getMeta(options.db, TELEGRAM_BOT_ID_KEY);
    checks.push({
      critical: true,
      detail:
        bound === null
          ? `not bound yet; this run will bind the database to bot ${botId.toString()}`
          : bound === botId.toString()
            ? `bound to bot ${bound}`
            : `database is bound to bot ${bound}, but the token belongs to bot ${botId.toString()}`,
      name: 'bot binding',
      ok: bound === null || bound === botId.toString(),
    });
  }

  const channels = options.db
    .prepare(
      `SELECT telegram_chat_id AS telegramChatId, title, linked_chat_id AS linkedChatId
       FROM channels WHERE enabled = 1 ORDER BY title ASC`,
    )
    .all() as EnabledChannelRow[];

  if (channels.length === 0) {
    checks.push({
      critical: false,
      detail: 'no enabled channels; add one with "kodama channel add --telegram-id <id>"',
      name: 'channels',
      ok: true,
    });
  }

  for (const channel of channels) {
    if (botId === null) {
      checks.push({
        critical: true,
        detail: `${channel.title} (${channel.telegramChatId}): skipped because the bot identity is unknown`,
        name: 'channel',
        ok: false,
      });
      continue;
    }
    try {
      const chatId = telegramIdAsNumber(BigInt(channel.telegramChatId));
      const chat = await options.api.getChat(chatId);
      const member = await options.api.getChatMember(chatId, telegramIdAsNumber(botId));
      const admin = member.status === 'administrator' || member.status === 'creator';
      checks.push({
        critical: true,
        detail: `${chat.title ?? channel.title} (${channel.telegramChatId}): bot is ${admin ? member.status : `not an administrator (status: ${member.status})`}`,
        name: 'channel',
        ok: admin,
      });
    } catch (error) {
      checks.push({
        critical: true,
        detail: `${channel.title} (${channel.telegramChatId}): ${safeErrorMessage(error)}`,
        name: 'channel',
        ok: false,
      });
    }

    if (channel.linkedChatId !== null) {
      try {
        const linkedChatId = telegramIdAsNumber(BigInt(channel.linkedChatId));
        const member = await options.api.getChatMember(linkedChatId, telegramIdAsNumber(botId));
        const admin = member.status === 'administrator' || member.status === 'creator';
        checks.push({
          critical: false,
          detail: `${channel.title} discussion group (${channel.linkedChatId}): bot is ${
            admin
              ? member.status
              : `not an administrator (status: ${member.status}); add the bot to the discussion group as an administrator to collect comments`
          }`,
          name: 'discussion group',
          ok: admin,
        });
      } catch (error) {
        checks.push({
          critical: false,
          detail: `${channel.title} discussion group (${channel.linkedChatId}): ${safeErrorMessage(error)}`,
          name: 'discussion group',
          ok: false,
        });
      }
    }
  }

  if (options.storage === null) {
    checks.push({
      critical: false,
      detail: 'disabled (S3 not configured); media URLs stay unavailable',
      name: 'media storage',
      ok: true,
    });
  } else {
    try {
      await options.storage.check();
      checks.push({
        critical: true,
        detail: 'S3 bucket is reachable',
        name: 'media storage',
        ok: true,
      });
    } catch (error) {
      checks.push({
        critical: true,
        detail: safeErrorMessage(error),
        name: 'media storage',
        ok: false,
      });
    }
  }

  return checks;
}
