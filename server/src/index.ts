import fs from 'node:fs';
import { Telegraf } from 'telegraf';
import { buildApp } from './app.js';
import { configureBotProfile, registerBot } from './bot/index.js';
import { loadConfig } from './config/index.js';
import { createContext } from './context.js';
import { openDatabase, runMigrations } from './database/client.js';
import { createLogger } from './lib/logger.js';
import { startProcessWatchdog } from './lib/process-diagnostics.js';
import { DisabledGateway, TelegrafGateway, type TelegramGateway } from './telegram/gateway.js';

/** Below docker-compose's stop_grace_period (30s). */
const SHUTDOWN_TIMEOUT_MS = 25_000;

async function main() {
  const config = loadConfig();
  const logger = createLogger(config);
  const stopProcessWatchdog = startProcessWatchdog(logger);

  const db = openDatabase(config.databaseFile);
  runMigrations(db);
  logger.info({ database: config.databaseFile }, 'Database ready');

  // Temp uploads from a previous run are orphaned; their backups are marked failed below.
  fs.rmSync(config.tmpDir, { recursive: true, force: true });
  fs.mkdirSync(config.tmpDir, { recursive: true });

  let bot: Telegraf | undefined;
  let telegram: TelegramGateway;
  if (config.telegram.botToken) {
    bot = new Telegraf(config.telegram.botToken, {
      telegram: config.telegram.apiRoot ? { apiRoot: config.telegram.apiRoot } : {},
      handlerTimeout: 60_000,
    });
    telegram = new TelegrafGateway(bot.telegram, config.telegram.apiRoot);
  } else {
    logger.warn('TELEGRAM_BOT_TOKEN is not set: bot, deliveries and notifications are disabled');
    telegram = new DisabledGateway();
  }

  // Fail loudly (but keep serving the API) if Telegram can't be reached with this configuration.
  if (config.telegram.botToken) {
    try {
      await telegram.getBotId();
      logger.info({ apiRoot: config.telegram.apiRoot ?? 'https://api.telegram.org' }, 'Connected to the Telegram Bot API');
    } catch (err) {
      const hint = config.telegram.apiRoot
        ? 'TELEGRAM_API_ROOT points to a local Bot API server: make sure it is running (docker compose --profile local-bot-api up -d) with TELEGRAM_API_ID/TELEGRAM_API_HASH set, or clear TELEGRAM_API_ROOT to use the official API.'
        : 'Check TELEGRAM_BOT_TOKEN and outbound internet access.';
      logger.error({ err: (err as Error).message }, `Cannot use the Telegram Bot API. ${hint}`);
    }
  }

  const ctx = createContext({ config, db, logger, telegram });
  const interrupted = ctx.backups.failInterrupted();
  if (interrupted) logger.warn({ count: interrupted }, 'Marked interrupted backups as failed');

  const app = await buildApp(ctx);
  await app.listen({ host: config.host, port: config.port });

  ctx.limiter.startSweeping();
  ctx.healthMonitor.start();
  ctx.selfBackupScheduler.start();

  if (bot && config.telegram.botEnabled) {
    registerBot(bot, ctx);
    await configureBotProfile(bot, ctx);
    bot
      .launch({ allowedUpdates: ['message', 'my_chat_member', 'callback_query'] })
      .catch((err) => logger.error({ err }, 'Telegram bot stopped with an error'));
    logger.info('Telegram bot started (long polling)');
  }

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down');
    // Must fire before Docker's stop_grace_period (30s) ends in SIGKILL, so the exit is ours.
    const force = setTimeout(() => {
      logger.error({ queue: ctx.backupQueue.size, selfBackupRunning: ctx.selfBackup.status().running }, 'Shutdown timed out, forcing exit');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    force.unref();
    let exitCode = 0;
    try {
      // Telegraf throws if the bot isn't polling (BOT_ENABLED=false, or launch failed); that must
      // not skip the rest of the shutdown (in-flight deliveries, closing SQLite).
      try {
        if (bot && config.telegram.botEnabled) bot.stop(signal);
      } catch (err) {
        logger.warn({ err: (err as Error).message }, 'Telegram bot was not running');
      }
      ctx.healthMonitor.stop();
      ctx.selfBackupScheduler.stop();
      ctx.limiter.stopSweeping();
      stopProcessWatchdog();
      await app.close();
      // Let in-flight deliveries and a running database backup finish before closing SQLite.
      await Promise.all([ctx.backupQueue.onIdle(), ctx.selfBackup.onIdle()]);
      db.$client.close();
      logger.info('Shutdown complete');
    } catch (err) {
      exitCode = 1;
      logger.error({ err }, 'Shutdown failed');
    } finally {
      process.exit(exitCode);
    }
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
