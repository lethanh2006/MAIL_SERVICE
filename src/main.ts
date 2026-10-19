import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { flushLogger, logException } from '@nrapp/observability';

import { AppModule } from './app.module';
import { appLogger, nestLogger } from './common/logging/logger';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule, { logger: nestLogger });
  app.enableShutdownHooks();

  // PORT đã được validateEnvironment kiểm tra và gán mặc định.
  const port = app.get(ConfigService).getOrThrow<number>('PORT');
  await app.listen(port);
  appLogger.info(
    { 'event.name': 'service.started', 'server.port': port },
    'Mail service đã khởi động',
  );
}

void bootstrap().catch(async (error: unknown) => {
  logException(
    appLogger,
    'process.bootstrap.failed',
    error,
    {},
    {
      message: 'Không thể khởi động dịch vụ thư',
      classification: {
        statusCode: 500,
        code: 'BOOTSTRAP_FAILED',
        expected: false,
        retryable: false,
        logLevel: 'fatal',
      },
    },
  );
  await flushLogger(appLogger);
  process.exitCode = 1;
});
