import { randomUUID } from 'node:crypto';

import { Injectable } from '@nestjs/common';

import { EInvoiceTransport, type TransportResult } from '../domain/einvoice-transport';

/** Always accepts. Marks itself `simulated` so the UI never presents it as a real DGI acknowledgement. */
@Injectable()
export class StubTransport extends EInvoiceTransport {
  readonly simulated = true;
  submit(): Promise<TransportResult> {
    return Promise.resolve({ platformRef: `STUB-${randomUUID()}`, status: 'accepted' });
  }
}
