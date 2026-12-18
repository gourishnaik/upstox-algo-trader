import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AlertService } from './alert.service';
import { AppController } from './app.controller';
import { BacktestService } from './backtest.service';
import { BackupService } from './backup.service';
import { BrokerStopService } from './broker-stop.service';
import { ExecutionService } from './execution.service';
import { MarketDataService } from './market-data.service';
import { MomentumEngine } from './momentum/engine.service';
import { MomentumMarketService } from './momentum/market.service';
import { MomentumController } from './momentum/momentum.controller';
import { MomentumScheduler } from './momentum/momentum.scheduler';
import { MomentumStore } from './momentum/momentum.store';
import { RiskService } from './risk.service';
import { SchedulerService } from './scheduler.service';
import { StoreService } from './store.service';
import { StrategyService } from './strategy.service';
import { UpstoxService } from './upstox.service';

@Module({
  imports: [ConfigModule.forRoot({ isGlobal: true })],
  controllers: [AppController, MomentumController],
  providers: [
    StoreService, AlertService, BackupService, BacktestService, UpstoxService, MarketDataService, RiskService, ExecutionService, BrokerStopService, StrategyService, SchedulerService,
    MomentumStore, MomentumMarketService, MomentumEngine, MomentumScheduler,
  ],
})
export class AppModule {}
