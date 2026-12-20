import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { AllExceptionsFilter } from './common/exception.filter';
import { apiConfig } from './config/api-config';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule);
  app.useGlobalFilters(new AllExceptionsFilter());
  app.enableShutdownHooks();
  await app.listen(apiConfig.port);
  new Logger('Api').log(`listening on ${apiConfig.port}`);
}

bootstrap().catch((err) => {
  console.error(err);
  process.exit(1);
});
