import { Module } from '@nestjs/common';

import { AdminModule } from '../admin/admin.module';
import { InvoicesModule } from '../invoices/invoices.module';

import { EInvoiceService } from './application/einvoice.service';
import { EInvoiceTransport } from './domain/einvoice-transport';
import { EInvoiceRepository } from './domain/einvoice.repository';
import { EInvoiceController } from './einvoice.controller';
import { KyselyEInvoiceRepository } from './infrastructure/kysely-einvoice.repository';
import { StubTransport } from './infrastructure/stub.transport';
import { InvoicePdfService } from './templates/invoice-pdf.service';
import { TemplateController } from './templates/template.controller';
import { TemplateService } from './templates/template.service';

@Module({
  imports: [InvoicesModule, AdminModule],
  controllers: [EInvoiceController, TemplateController],
  providers: [
    EInvoiceService,
    TemplateService,
    InvoicePdfService,
    { provide: EInvoiceRepository, useClass: KyselyEInvoiceRepository },
    // ponytail: single stub transport; add an env-selected provider when the DGI API is published.
    { provide: EInvoiceTransport, useClass: StubTransport },
  ],
})
export class EInvoiceModule {}
