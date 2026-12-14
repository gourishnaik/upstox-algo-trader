import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { StoreService } from './store.service';

@Injectable()
export class SchedulerService implements OnModuleInit,OnModuleDestroy {
  private timer?:NodeJS.Timeout;
  constructor(private store:StoreService){}
  onModuleInit(){if(process.env.AUTO_START!=='true'){this.store.log('Automation scheduler is OFF; enable AUTO_START after paper validation','WARN');return;}this.timer=setInterval(()=>this.tick(),30000);this.store.log('Automation scheduler started');}
  onModuleDestroy(){if(this.timer)clearInterval(this.timer);}
  private tick(){
    const now=new Date(),ist=new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Kolkata',hour:'2-digit',minute:'2-digit',hour12:false}).format(now);
    // Deliberately records schedule heartbeats. Production callbacks need a verified holiday calendar,
    // instrument map and earnings provider; manual API triggers remain available until configured.
    if(['08:45','09:15','09:30','09:35','15:30','16:00','16:30'].includes(ist))this.store.log(`Scheduler checkpoint ${ist} IST`);
  }
}
