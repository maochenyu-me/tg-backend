import type { Db } from './database.js';

export const TELEGRAM_BOT_ID_KEY = 'telegram_bot_id';
export const TELEGRAM_UPDATE_OFFSET_KEY = 'telegram_update_offset';

export function getMeta(db: Db, key: string): string | null {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

export function setMeta(db: Db, key: string, value: string): void {
  db.prepare(
    'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, value);
}

/**
 * Binds the database to one Telegram Bot numeric ID the first time it is called.
 * Later calls must use the same bot; switching tokens requires a migration.
 */
export function bindTelegramBot(db: Db, botId: bigint): void {
  const stored = getMeta(db, TELEGRAM_BOT_ID_KEY);
  if (stored === null) {
    setMeta(db, TELEGRAM_BOT_ID_KEY, botId.toString());
    return;
  }
  if (stored !== botId.toString()) {
    throw new Error(
      `Database is already bound to Telegram bot ${stored}; refusing to use bot ${botId.toString()}`,
    );
  }
}
