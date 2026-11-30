import { Controller, Get, HttpCode, Param, Post, Query, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { z } from 'zod';

import { RequireCap } from '../../common/decorators/require-cap.decorator';
import { RequiresModule } from '../../common/decorators/require-module.decorator';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { TenantContext } from '../../common/tenant/tenant-context';

import { EInvoiceService } from './application/einvoice.service';
import type { EInvoiceFormatId } from './domain/einvoice.repository';

const FormatQuery = z.object({ format: z.enum(['ubl', 'cii', 'facturx']).default('ubl') });
type FormatQuery = z.infer<typeof FormatQuery>;

@ApiTags('einvoice')
@ApiBearerAuth()
@RequiresModule('invoices')
@Controller({ path: 'invoices', version: '1' })
export class EInvoiceController {
  constructor(
    private readonly svc: EInvoiceService,
    private readonly tenant: TenantContext,
  ) {}

  private bid(): string {
    const id = this.tenant.getBusinessId();
    if (!id) throw new Error('missing tenant');
    return id;
  }

  @Get(':id/einvoice')
  @RequireCap('billing.manage')
  async download(
    @Param('id') id: string,
    @Query(new ZodValidationPipe(FormatQuery)) q: FormatQuery,
    @Res() res: Response,
  ): Promise<void> {
    const f = await this.svc.generate(this.bid(), id, q.format as EInvoiceFormatId);
    res.setHeader('content-type', `${f.mime}; charset=utf-8`);
    res.setHeader('content-disposition', `attachment; filename="${f.filename.replace(/[^\w.-]/g, '_')}"`);
    res.setHeader('x-content-sha256', f.sha256);
    res.send(f.buffer);
  }

  @Get(':id/einvoice/status')
  @RequireCap('billing.manage')
  status(@Param('id') id: string): Promise<unknown> {
    return this.svc.status(this.bid(), id);
  }

  @Post(':id/einvoice/submit')
  @RequireCap('billing.manage')
  @HttpCode(200)
  submit(@Param('id') id: string, @Query(new ZodValidationPipe(FormatQuery)) q: FormatQuery): Promise<unknown> {
    return this.svc.submit(this.bid(), id, q.format as EInvoiceFormatId);
  }
}
