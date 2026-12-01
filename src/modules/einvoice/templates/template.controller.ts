import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Res, UploadedFile, UseInterceptors } from '@nestjs/common';
import { Inject } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';

import { RequireCap } from '../../../common/decorators/require-cap.decorator';
import { RequiresModule } from '../../../common/decorators/require-module.decorator';
import { ValidationError } from '../../../common/errors';
import { ZodValidationPipe } from '../../../common/pipes/zod-validation.pipe';
import { LocalStorageService } from '../../../common/storage/local-storage.service';
import { TenantContext } from '../../../common/tenant/tenant-context';
import { ENV_TOKEN } from '../../../config/config.module';
import type { Env } from '../../../config/env';
import { BusinessSettingsService } from '../../admin/application/business-settings.service';
import { InvoicesService } from '../../invoices/application/invoices.service';
import { localDay } from '../../invoices/domain/seal';

import { InvoicePdfService } from './invoice-pdf.service';
import { mockInvoice } from './mock-invoice';
import { InvoiceTemplateSchema, presetCatalog, type InvoiceTemplateInput } from './template.schema';
import { TemplateService } from './template.service';

const pdf = (res: Response, buf: Buffer, name: string): void => {
  res.setHeader('content-type', 'application/pdf');
  res.setHeader('content-disposition', `inline; filename="${name.replace(/[^\w.-]/g, '_')}"`);
  res.send(buf);
};

@ApiTags('invoice-template')
@ApiBearerAuth()
@RequiresModule('invoices')
@Controller({ version: '1' })
export class TemplateController {
  constructor(
    private readonly templates: TemplateService,
    private readonly pdfs: InvoicePdfService,
    private readonly invoices: InvoicesService,
    private readonly settings: BusinessSettingsService,
    private readonly storage: LocalStorageService,
    private readonly tenant: TenantContext,
    @Inject(ENV_TOKEN) private readonly env: Env,
  ) {}

  private bid(): string {
    const id = this.tenant.getBusinessId();
    if (!id) throw new Error('missing tenant');
    return id;
  }

  private async logo(): Promise<Buffer | null> {
    return (await this.settings.readLogo().catch(() => null))?.buffer ?? null;
  }

  @Get('invoice-template')
  @RequireCap('settings.manage')
  get(): Promise<unknown> {
    return this.templates.get(this.bid());
  }

  @Get('invoice-template/presets')
  @RequireCap('settings.manage')
  presets(): unknown {
    return presetCatalog();
  }

  @Put('invoice-template')
  @RequireCap('settings.manage')
  update(@Body(new ZodValidationPipe(InvoiceTemplateSchema)) body: InvoiceTemplateInput): Promise<unknown> {
    return this.templates.update(this.bid(), body);
  }

  @Post('invoice-template/signature')
  @RequireCap('settings.manage')
  @HttpCode(204)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 1024 * 1024 } }))
  async uploadSignature(@UploadedFile() file: Express.Multer.File | undefined): Promise<void> {
    if (!file) throw new ValidationError('file is required');
    await this.templates.uploadSignature(this.bid(), file.buffer);
  }

  @Delete('invoice-template/signature')
  @RequireCap('settings.manage')
  @HttpCode(204)
  async removeSignature(): Promise<void> {
    await this.templates.removeSignature(this.bid());
  }

  /** Mock invoice rendered with saved template + unsaved overrides (POST: colours stay out of URLs/logs). */
  @Post('invoice-template/preview')
  @RequireCap('settings.manage')
  @HttpCode(200)
  async preview(@Body(new ZodValidationPipe(InvoiceTemplateSchema)) body: InvoiceTemplateInput, @Res() res: Response): Promise<void> {
    const bid = this.bid();
    const template = await this.templates.preview(bid, body);
    const seller = await this.invoices.liveSeller(bid);
    const m = mockInvoice(seller, template.invoicePrefix);
    const buf = await this.pdfs.render({
      invoice: m.invoice, seller, buyer: m.buyer, template, logo: await this.logo(),
      signature: template.hasSignature ? await this.templates.signature(bid) : null,
      tijaruUrl: this.env.TIJARU_URL, draft: false,
    });
    pdf(res, buf, 'apercu-facture.pdf');
  }

  @Get('invoices/:id/pdf')
  @RequireCap('billing.manage')
  async invoicePdf(@Param('id') id: string, @Res() res: Response): Promise<void> {
    const bid = this.bid();
    const inv = await this.invoices.get(bid, id);
    const draft = !inv.issuedAt;
    const parties = draft ? await this.invoices.liveParties(bid, inv.customerId) : { seller: inv.sellerSnapshot!, buyer: inv.buyerSnapshot! };
    const credited = inv.creditOfId ? await this.invoices.get(bid, inv.creditOfId).then((o) => ({ number: o.number, day: o.issuedDay ?? localDay(o.date) })) : undefined;
    const template = await this.templates.get(bid);
    const buf = await this.pdfs.render({
      invoice: inv, ...parties, credited, template, logo: await this.logo(),
      signature: template.hasSignature ? await this.templates.signature(bid) : null,
      tijaruUrl: this.env.TIJARU_URL, draft,
    });
    pdf(res, buf, `${draft ? 'brouillon' : inv.number}.pdf`);
  }
}
