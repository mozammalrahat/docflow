import { buildApp } from './app.js';

const port = Number(process.env.PORT ?? 3000);
const app = buildApp();

const shutdown = async (signal: string) => {
  app.log.info({ signal }, 'shutting down');
  await app.close();
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

app.listen({ port, host: '0.0.0.0' }).catch((err: unknown) => {
  app.log.error(err, 'failed to start');
  process.exit(1);
});
