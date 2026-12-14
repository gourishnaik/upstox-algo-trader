import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AppController } from './app.controller';
import { RiskService } from './risk.service';
import { SchedulerService } from './scheduler.service';
import { StoreService } from './store.service';
import { StrategyService } from './strategy.service';
import { UpstoxService } from './upstox.service';
import { MarketDataService } from './market-data.service';

@Module({imports:[ConfigModule.forRoot({isGlobal:true})],controllers:[AppController],providers:[StoreService,UpstoxService,MarketDataService,RiskService,StrategyService,SchedulerService]})
export class AppModule {}
