import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';

import type { AuthUser } from '../../common/auth/auth-user.type';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { RequireCap } from '../../common/decorators/require-cap.decorator';
import { RequiresModule } from '../../common/decorators/require-module.decorator';
import { SkipTenantTx } from '../../common/decorators/skip-tenant-tx.decorator';
import { ValidationError } from '../../common/errors';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { TenantContext } from '../../common/tenant/tenant-context';
import { hasPermission } from '../../domain/permissions';

import { ExpenseReportPdfService } from './application/expense-report-pdf.service';
import { ExpensesService } from './application/expenses.service';
import {
  type CreateExpenseInput,
  CreateExpenseSchema,
  type ListExpensesQuery,
  ListExpensesSchema,
  type RefuseExpenseInput,
  RefuseExpenseSchema,
  type UpdateExpenseInput,
  UpdateExpenseSchema,
} from './dto/expense.dto';

const MAX_RECEIPT_BYTES = 8 * 1024 * 1024;

const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  webp: 'image/webp',
  jpg: 'image/jpeg',
  pdf: 'application/pdf',
};

@ApiTags('expenses')
@ApiBearerAuth()
@RequiresModule('expenses')
@Controller({ path: 'expenses', version: '1' })
export class ExpensesController {
  constructor(
    private readonly svc: ExpensesService,
    private readonly pdf: ExpenseReportPdfService,
    private readonly tenant: TenantContext,
  ) {}

  @Get()
  @RequireCap('expenses.view')
  list(
    @Query(new ZodValidationPipe(ListExpensesSchema)) query: ListExpensesQuery,
    @CurrentUser() user: AuthUser,
  ): Promise<unknown> {
    if (!hasPermission(user, 'expenses.viewAll')) query.createdById = user.id;
    return this.svc.list(query);
  }

  // Declared before ':id' so "summary" is not swallowed by the param route.
  @Get('summary')
  @RequireCap('expenses.view')
  summary(
    @Query(new ZodValidationPipe(ListExpensesSchema)) query: ListExpensesQuery,
    @CurrentUser() user: AuthUser,
  ): Promise<unknown> {
    if (!hasPermission(user, 'expenses.viewAll')) query.createdById = user.id;
    return this.svc.summary(query);
  }

  // Declared before ':id' so "report" is not swallowed by the param route.
  // Company-wide document: employees (own-only access) must not export everyone's expenses.
  @Get('report')
  @RequireCap('expenses.viewAll')
  async report(
    @Query('month') month: string | undefined,
    @Query('quarter') quarter: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const businessId = this.tenant.getBusinessId();
    if (!businessId) throw new ValidationError('missing tenant context');
    if (Boolean(month) === Boolean(quarter)) {
      throw new ValidationError('provide exactly one of month or quarter');
    }
    const data = quarter
      ? await this.svc.quarterlyReportData(quarter, businessId)
      : await this.svc.monthlyReportData(month ?? '', businessId);
    const buf = await this.pdf.render(data);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="depenses-${data.period}.pdf"`);
    res.setHeader('Content-Length', String(buf.length));
    res.end(buf);
  }

  /**
   * Upload a receipt photo and get back suggested field values.
   *
   * Returns a draft only — no Expense row is created. The user confirms the
   * numbers in the form and saves from there.
   */
  @Post('scan')
  @SkipTenantTx() // OCR can take up to OCR_TIMEOUT_MS — don't pin a pooled connection meanwhile
  @RequireCap('expenses.create')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_RECEIPT_BYTES } }))
  scan(
    @UploadedFile() file: Express.Multer.File | undefined,
    @Query('uploadOnly') uploadOnly?: string,
  ): Promise<unknown> {
    if (!file) throw new ValidationError('file is required');
    const businessId = this.tenant.getBusinessId();
    if (!businessId) throw new ValidationError('missing tenant context');
    return this.svc.scan(file.buffer, businessId, uploadOnly === 'true');
  }

  @Get(':id')
  @RequireCap('expenses.view')
  get(@Param('id') id: string, @CurrentUser() user: AuthUser): Promise<unknown> {
    return this.svc.get(id, user);
  }

  /** Who did what, when — creation, edits (old → new), submission, decision (with reason), reset. */
  @Get(':id/history')
  @RequireCap('expenses.view')
  history(@Param('id') id: string, @CurrentUser() user: AuthUser): Promise<unknown> {
    return this.svc.history(id, user);
  }

  /**
   * Receipts are served here rather than by static middleware: a static mount
   * would make every tenant's receipts readable to anyone holding a URL, and
   * receipts carry supplier names and amounts.
   */
  @Get(':id/receipt')
  @RequireCap('expenses.view')
  async receipt(@Param('id') id: string, @CurrentUser() user: AuthUser, @Res() res: Response): Promise<void> {
    const { buffer, ext } = await this.svc.readReceipt(id, user);
    res.setHeader('content-type', MIME_BY_EXT[ext] ?? 'image/jpeg');
    res.setHeader('cache-control', 'private, max-age=3600');
    res.send(buffer);
  }

  @Post()
  @RequireCap('expenses.create')
  create(
    @Body(new ZodValidationPipe(CreateExpenseSchema)) body: CreateExpenseInput,
    @CurrentUser() user: AuthUser,
  ): Promise<unknown> {
    return this.svc.create(body, user);
  }

  @Patch(':id')
  @RequireCap('expenses.edit')
  update(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdateExpenseSchema)) body: UpdateExpenseInput,
    @CurrentUser() user: AuthUser,
  ): Promise<unknown> {
    return this.svc.update(id, body, user);
  }

  @Delete(':id')
  @HttpCode(204)
  @RequireCap('expenses.delete')
  async remove(@Param('id') id: string, @CurrentUser() user: AuthUser): Promise<void> {
    await this.svc.remove(id, user);
  }

  // ── Approval workflow ──

  /** draft → submitted (the owner's own expense is approved on the spot). */
  @Post(':id/submit')
  @HttpCode(200)
  @RequireCap('expenses.create')
  submit(@Param('id') id: string, @CurrentUser() user: AuthUser): Promise<unknown> {
    return this.svc.submit(id, user);
  }

  @Post(':id/approve')
  @HttpCode(200)
  @RequireCap('expenses.approve')
  approve(@Param('id') id: string, @CurrentUser() user: AuthUser): Promise<unknown> {
    return this.svc.approve(id, user);
  }

  @Post(':id/refuse')
  @HttpCode(200)
  @RequireCap('expenses.approve')
  refuse(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(RefuseExpenseSchema)) body: RefuseExpenseInput,
    @CurrentUser() user: AuthUser,
  ): Promise<unknown> {
    return this.svc.refuse(id, body.reason, user);
  }

  /** Recall to draft (creator: own submitted/refused; approver: also approved). */
  @Post(':id/reset')
  @HttpCode(200)
  @RequireCap('expenses.view')
  reset(@Param('id') id: string, @CurrentUser() user: AuthUser): Promise<unknown> {
    return this.svc.reset(id, user);
  }

  // ── Expense photos (additional images) ──

  @Post(':id/photos')
  @RequireCap('expenses.edit')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_RECEIPT_BYTES } }))
  addPhoto(
    @Param('id') id: string,
    @UploadedFile() file: Express.Multer.File | undefined,
    @CurrentUser() user: AuthUser,
  ): Promise<unknown> {
    if (!file) throw new ValidationError('file is required');
    const businessId = this.tenant.getBusinessId();
    if (!businessId) throw new ValidationError('missing tenant context');
    return this.svc.addPhoto(id, file.buffer, businessId, user);
  }

  @Get(':id/photos')
  @RequireCap('expenses.view')
  listPhotos(@Param('id') id: string, @CurrentUser() user: AuthUser): Promise<unknown> {
    return this.svc.listPhotos(id, user);
  }

  @Get(':id/photos/:photoId')
  @RequireCap('expenses.view')
  async servePhoto(
    @Param('photoId') photoId: string,
    @CurrentUser() user: AuthUser,
    @Res() res: Response,
  ): Promise<void> {
    const { buffer, ext } = await this.svc.readPhoto(photoId, user);
    res.setHeader('content-type', MIME_BY_EXT[ext] ?? 'image/jpeg');
    res.setHeader('cache-control', 'private, max-age=3600');
    res.send(buffer);
  }

  @Delete(':id/photos/:photoId')
  @HttpCode(204)
  @RequireCap('expenses.delete')
  async removePhoto(@Param('photoId') photoId: string, @CurrentUser() user: AuthUser): Promise<void> {
    await this.svc.removePhoto(photoId, user);
  }
}
