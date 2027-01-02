import { serve } from '@hono/node-server';
import { createApp, defaultPublicClientAddress } from './app.js';
import type { ServerConfig } from './config.js';
import { openDatabase } from './db/database.js';
import { migrate } from './db/migrations.js';
import { HttpEmojiReader } from './media/emoji.js';
import { S3PublicMediaReader } from './media/reader.js';
import { MediaStorage } from './media/s3.js';
import { MediaWorker } from './media/worker.js';
import { SqliteMessageRepository } from './messages/repository.js';
import { GrammyTelegramApi, type TelegramApi } from './telegram/api.js';
import { TelegramPoller } from './telegram/poller.js';
import { UpdateWorker } from './telegram/worker.js';
import { safeErrorMessage } from './util.js';
import { VERSION } from './version.js';

export interface StartServerOptions {
  config: ServerConfig;
  log?: (message: string) => void;
  /** Test seam; defaults to the real Telegram Bot API client. */
  telegramApi?: TelegramApi;
  workerEnabled?: boolean;
}

export interface RunningServer {
  port: number;
  stop(): Promise<void>;
}

export async function startServer(options: StartServerOptions): Promise<RunningServer> {
  const { config } = options;
  const log = options.log ?? ((message: string) => console.log(`[kodama] ${message}`));
  const db = openDatabase(config.databasePath);
  migrate(db);

  const api = options.telegramApi ?? new GrammyTelegramApi(config.telegram.botToken);
  const storage =
    config.media.enabled && config.media.s3 ? new MediaStorage(config.media.s3) : null;
  const repository = new SqliteMessageRepository(db, {
    mediaEnabled: storage !== null,
    mediaPublicBaseUrl: config.media.publicBaseUrl,
  });
  const mediaReader = storage ? new S3PublicMediaReader(db, storage) : null;

  const app = createApp({
    canonicalOrigin: config.publicOrigin,
    discovery: repository,
    emoji: new HttpEmojiReader(),
    media: mediaReader,
    messages: repository,
    publicApi: config.publicApi,
    publicClientAddress: defaultPublicClientAddress,
    readiness: () => {
      db.prepare('SELECT 1 AS ok').get();
    },
    version: VERSION,
  });

  const abort = new AbortController();
  let stopping = false;
  let stopPromise: Promise<void> | undefined;

  const stop = (): Promise<void> => {
    stopPromise ??= new Promise<void>((resolve) => {
      stopping = true;
      abort.abort(new Error('Server is shutting down'));
      server.close(() => {
        try {
          db.close();
        } catch {
          // Ignore close errors during shutdown.
        }
        resolve();
      });
    });
    return stopPromise;
  };

  const server = serve(
    { fetch: app.fetch, hostname: '0.0.0.0', port: config.port },
    (info) => log(`HTTP server listening on port ${info.port}`),
  );

  const workerEnabled = options.workerEnabled ?? config.workerEnabled;
  if (workerEnabled) {
    const poller = new TelegramPoller({ api, db, log, signal: abort.signal });
    const updateWorker = new UpdateWorker({
      db,
      log,
      mediaEnabled: storage !== null,
    });
    const tasks: Promise<void>[] = [
      poller.run(),
      updateWorker.run(abort.signal),
    ];
    if (storage) {
      const mediaWorker = new MediaWorker({ api, db, log, storage });
      tasks.push(mediaWorker.run(abort.signal));
    }
    for (const task of tasks) {
      task.catch((error: unknown) => {
        if (stopping) {
          return;
        }
        log(`worker stopped with a fatal error: ${safeErrorMessage(error)}`);
        process.exitCode = 1;
        void stop();
      });
    }
  }

  return {
    port: config.port,
    stop,
  };
}
