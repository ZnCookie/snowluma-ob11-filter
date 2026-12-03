import { loadConfig } from './config.js';
import { Logger } from './logger.js';
import { ReverseWsProxyServer } from './proxy.js';

function resolveConfigPath(): string {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if ((args[i] === '--config' || args[i] === '-c') && args[i + 1]) {
      return args[i + 1];
    }
  }
  return process.env.CONFIG_PATH ?? './config.json';
}

async function main(): Promise<void> {
  const configPath = resolveConfigPath();
  const config = loadConfig(configPath);
  const logger = new Logger(config.logLevel);
  const server = new ReverseWsProxyServer(config, logger);

  await server.start();

  const shutdown = async (signal: string): Promise<void> => {
    logger.info(`Received ${signal}, shutting down...`);
    await server.stop();
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
}

main().catch((err) => {
  console.error('[FATAL]', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
