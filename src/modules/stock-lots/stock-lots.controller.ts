import { Body, Controller, Get, Param, Patch, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';

import type { AuthUser } from '../../common/auth/auth-user.type';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { RequireCap } from '../../common/decorators/require-cap.decorator';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';

import { StockLotsService } from './application/stock-lots.service';
import {
  type ListLotsQuery,
  ListLotsQuerySchema,
  type LotDto,
  type ProductLotsDto,
  type UpdateLotCostInput,
  UpdateLotCostSchema,
} from './dto/stock-lot.dto';

// Root-path controller: `products/:id/lots` is a distinct, longer path than anything in
// ProductsController (`:id`, `:id/image`, `by-barcode/:code`), so registration order cannot shadow it.
@ApiTags('stock-lots')
@ApiBearerAuth()
@Controller({ version: '1' })
export class StockLotsController {
  constructor(private readonly svc: StockLotsService) {}

  @Get('products/:id/lots')
  @RequireCap('products.viewPurchasePrice')
  list(
    @Param('id') id: string,
    @Query(new ZodValidationPipe(ListLotsQuerySchema)) query: ListLotsQuery,
  ): Promise<ProductLotsDto> {
    return this.svc.listForProduct(id, query);
  }

  @Patch('stock-lots/:id')
  @RequireCap('products.edit', 'products.viewPurchasePrice')
  updateCost(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdateLotCostSchema)) body: UpdateLotCostInput,
  ): Promise<LotDto> {
    return this.svc.updateCost(user, id, body.unitCost);
  }
}
