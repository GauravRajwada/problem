import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { WorkerModule } from './worker.module';
import { log } from './worker/log';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.createApplicationContext(WorkerModule, { logger: ['error', 'warn'] });
  // Not enableShutdownHooks(): it re-raises the signal after close, so the exit code would not be 0.
  let closing = false;
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      // A repeated signal (e.g. relayed by a wrapper) must not kill the process mid-batch.
      if (closing) return;
      closing = true;
      log('signal', { signal });
      app
        .close()
        .then(() => process.exit(0))
        .catch((err) => {
          console.error(err);
          process.exit(1);
        });
    });
  }
}

bootstrap().catch((err) => {
  console.error(err);
  process.exit(1);
});
