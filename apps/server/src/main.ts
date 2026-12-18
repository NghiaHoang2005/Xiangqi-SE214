import 'reflect-metadata';
import { SafeNestLogger, StructuredLogger } from './common/structured-logger';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { configureApp } from './bootstrap';
import { loadDotEnv } from './env';

loadDotEnv();

async function bootstrap() {
  const app = configureApp(
    await NestFactory.create(AppModule, { logger: new SafeNestLogger(), abortOnError: false }),
  );
  const port = Number(process.env.SERVER_PORT ?? 3000);
  await app.listen(port);
  new StructuredLogger('Bootstrap').log('SERVER_STARTED');
}

void bootstrap().catch(() => {
  new StructuredLogger('Bootstrap').error('STARTUP_FAILED', { reasonCode: 'STARTUP_FAILED' });
  process.exit(1);
});
