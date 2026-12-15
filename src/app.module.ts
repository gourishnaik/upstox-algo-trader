import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AppController } from './app.controller';
import { BacktestService } from './backtest.service';
import { BrokerStopService } from './broker-stop.service';
import { ExecutionService } from './execution.service';
import { MarketDataService } from './market-data.service';
import { RiskService } from './risk.service';
import { SchedulerService } from './scheduler.service';
import { StoreService } from './store.service';
import { StrategyService } from './strategy.service';
import { UpstoxService } from './upstox.service';

@Module({
  imports: [ConfigModule.forRoot({ isGlobal: true })],
  controllers: [AppController],
  providers: [StoreService, BacktestService, UpstoxService, MarketDataService, RiskService, ExecutionService, BrokerStopService, StrategyService, SchedulerService],
})
export class AppModule {}
