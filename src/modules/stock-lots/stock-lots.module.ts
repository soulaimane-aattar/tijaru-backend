import { Module } from '@nestjs/common';

import { StockLotsService } from './application/stock-lots.service';
import { StockLotsRepository } from './domain/stock-lots.repository';
import { KyselyStockLotsRepository } from './infrastructure/kysely-stock-lots.repository';
import { StockLotsController } from './stock-lots.controller';

@Module({
  controllers: [StockLotsController],
  providers: [
    StockLotsService,
    { provide: StockLotsRepository, useClass: KyselyStockLotsRepository },
  ],
})
export class StockLotsModule {}
