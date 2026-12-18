import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { existsSync } from 'fs';
import { join } from 'path';
import { AppModule } from './app.module';
import { authentication, dashboardPassword } from './auth';
import { configuredCapital, loadConfig } from './config';
import { loadMomentumConfig, MA_TREND, NIFTY500_MOMENTUM, strategyActive } from './momentum/momentum.config';

async function bootstrap() {
  // ConfigModule loads .env during module init; load it first so validation sees the same values.
  if (existsSync('.env')) process.loadEnvFile('.env');
  // Fail fast on bad configuration instead of trading with a silently defaulted value.
  loadConfig();
  if (strategyActive(MA_TREND)) configuredCapital();
  const password = dashboardPassword();
  if (strategyActive(NIFTY500_MOMENTUM)) loadMomentumConfig();
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  // Before the pages and the API.
  app.use(authentication(password));
  app.enableShutdownHooks();
  // The home page belongs to the MA trend strategy while it runs, otherwise to the momentum strategy.
  app.useStaticAssets(join(process.cwd(), 'public'), { index: strategyActive(MA_TREND) ? 'index.html' : 'momentum.html' });
  const port = Number(process.env.PORT || 4300);
  // Only this computer, unless BIND_ADDRESS says otherwise. In Docker, compose.yaml limits the published port instead.
  await app.listen(port, process.env.LISTEN_HOST || process.env.BIND_ADDRESS || '127.0.0.1');
  console.log(`Dashboard: http://localhost:${port}`);
}
bootstrap().catch(error => { console.error(error instanceof Error ? error.message : error); process.exit(1); });
