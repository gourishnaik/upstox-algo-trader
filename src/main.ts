import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { existsSync } from 'fs';
import { join } from 'path';
import { AppModule } from './app.module';
import { configuredCapital, loadConfig } from './config';
import { loadMomentumConfig, NIFTY500_MOMENTUM, strategyActive } from './momentum/momentum.config';

async function bootstrap() {
  // ConfigModule loads .env during module init; load it first so validation sees the same values.
  if (existsSync('.env')) process.loadEnvFile('.env');
  // Fail fast on bad configuration instead of trading with a silently defaulted value.
  loadConfig();
  configuredCapital();
  if (strategyActive(NIFTY500_MOMENTUM)) loadMomentumConfig();
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  app.enableCors();
  app.enableShutdownHooks();
  app.useStaticAssets(join(process.cwd(), 'public'));
  const port = Number(process.env.PORT || 4300);
  await app.listen(port);
  console.log(`MA trend dashboard: http://localhost:${port}`);
}
bootstrap().catch(error => { console.error(error instanceof Error ? error.message : error); process.exit(1); });
