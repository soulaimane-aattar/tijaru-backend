import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { LoggerModule } from 'nestjs-pino';

import { DocumentAuditController } from './common/audit/document-audit.controller';
import { ImpersonationAuditInterceptor } from './common/audit/impersonation-audit.interceptor';
import { HttpExceptionFilter } from './common/filters/http-exception.filter';
import { CapsGuard } from './common/guards/caps.guard';
import { JwtAuthGuard } from './common/guards/jwt.guard';
import { LimitGuard } from './common/guards/limit.guard';
import { ModuleGuard } from './common/guards/module.guard';
import { SubscriptionGuard } from './common/guards/subscription.guard';
import { MailModule } from './common/mail/mail.module';
import { StorageModule } from './common/storage/storage.module';
import { TenantInterceptor } from './common/tenant/tenant.interceptor';
import { ConfigModule, ENV_TOKEN } from './config/config.module';
import type { Env } from './config/env';
import { KyselyModule } from './database';
import { ActivityModule } from './modules/activity/activity.module';
import { AdminModule } from './modules/admin/admin.module';
import { AuthModule } from './modules/auth/auth.module';
import { BugReportsModule } from './modules/bug-reports/bug-reports.module';
import { CategoriesModule } from './modules/categories/categories.module';
import { CustomersModule } from './modules/customers/customers.module';
import { DeliveryNotesModule } from './modules/delivery-notes/delivery-notes.module';
import { EInvoiceModule } from './modules/einvoice/einvoice.module';
import { EstimatesModule } from './modules/estimates/estimates.module';
import { ExpenseCategoriesModule } from './modules/expense-categories/expense-categories.module';
import { ExpensesModule } from './modules/expenses/expenses.module';
import { HealthModule } from './modules/health/health.module';
import { HrModule } from './modules/hr/hr.module';
import { IntegrationsModule } from './modules/integrations/integrations.module';
import { InventoryModule } from './modules/inventory/inventory.module';
import { InvoicesModule } from './modules/invoices/invoices.module';
import { MarketplaceModule } from './modules/marketplace/marketplace.module';
import { MovementsModule } from './modules/movements/movements.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { PlatformAdminModule } from './modules/platform-admin/platform-admin.module';
import { PosModule } from './modules/pos/pos.module';
import { ProductsModule } from './modules/products/products.module';
import { PurchaseOrdersModule } from './modules/purchase-orders/po.module';
import { ReportsModule } from './modules/reports/reports.module';
import { StockLedgerModule } from './modules/stock-ledger/stock-ledger.module';
import { StockLotsModule } from './modules/stock-lots/stock-lots.module';
import { SuppliersModule } from './modules/suppliers/suppliers.module';
import { UsersModule } from './modules/users/users.module';
import { WarehousesModule } from './modules/warehouses/warehouses.module';

@Module({
  imports: [
    KyselyModule,
    ConfigModule,
    StorageModule,
    MailModule,
    ScheduleModule.forRoot(),
    AuthModule,
    UsersModule,
    ProductsModule,
    MovementsModule,
    WarehousesModule,
    CategoriesModule,
    SuppliersModule,
    CustomersModule,
    PosModule,
    AdminModule,
    PurchaseOrdersModule,
    InventoryModule,
    InvoicesModule,
    EInvoiceModule,
    EstimatesModule,
    DeliveryNotesModule,
    ReportsModule,
    StockLotsModule,
    ActivityModule,
    NotificationsModule,
    ExpensesModule,
    ExpenseCategoriesModule,
    HealthModule,
    PlatformAdminModule,
    StockLedgerModule,
    HrModule,
    MarketplaceModule,
    IntegrationsModule,
    BugReportsModule,
    LoggerModule.forRootAsync({
      inject: [ENV_TOKEN],
      useFactory: (env: Env) => ({
        pinoHttp: {
          level: env.LOG_LEVEL,
          ...(env.NODE_ENV === 'development'
            ? { transport: { target: 'pino-pretty', options: { singleLine: true } } }
            : {}),
        },
      }),
    }),
    ThrottlerModule.forRoot({
      throttlers: [{ ttl: 60_000, limit: 120 }],
      // e2e suites log in dozens of times from one IP; prod limits stay untouched.
      skipIf: () => process.env.NODE_ENV === 'test',
    }),
    JwtModule.register({ global: true }),
  ],
  controllers: [DocumentAuditController],
  providers: [
    // TenantContext comes from the global ConfigModule — a single
    // instance each, so the tenant ALS store is shared between the HTTP
    // interceptor and `Db`.
    { provide: APP_FILTER, useClass: HttpExceptionFilter },
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: SubscriptionGuard },
    { provide: APP_GUARD, useClass: ModuleGuard },
    { provide: APP_GUARD, useClass: LimitGuard },
    { provide: APP_GUARD, useClass: CapsGuard },
    { provide: APP_INTERCEPTOR, useClass: TenantInterceptor },
    { provide: APP_INTERCEPTOR, useClass: ImpersonationAuditInterceptor },
  ],
})
export class AppModule {}
