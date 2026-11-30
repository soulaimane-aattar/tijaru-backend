import {
  type CallHandler,
  type ExecutionContext,
  Injectable,
  type NestInterceptor,
} from '@nestjs/common';
import { type Observable, map } from 'rxjs';

import { hasPermission } from '../../domain/permissions';
import type { AuthUser } from '../auth/auth-user.type';

/**
 * Removes purchase-cost fields (`purchase` on products, `avgCost` on stock levels, `unitCost`/`unit_cost`
 * on movements) at any depth of the payload when the actor lacks `products.viewPurchasePrice`. Spec §6.2 / §7.6.
 * `unitPrice` (selling price) stays.
 */
@Injectable()
export class StripPurchasePriceInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const user = context.switchToHttp().getRequest<{ user?: AuthUser }>().user;
    const allowed = user ? hasPermission(user, 'products.viewPurchasePrice') : false;
    return next.handle().pipe(map((data) => (allowed ? data : stripPurchaseCost(data))));
  }
}

const HIDDEN = new Set(['purchase', 'unitCost', 'unit_cost', 'avgCost']);

/** Walks arrays and plain objects only (Dates, Buffers, class instances pass through untouched). */
export function stripPurchaseCost(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripPurchaseCost);
  if (value === null || typeof value !== 'object') return value;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([k]) => !HIDDEN.has(k))
      .map(([k, v]) => [k, stripPurchaseCost(v)]),
  );
}
