import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../services/contractService', () => ({
  getContract: vi.fn(),
  generateDueInvoice: vi.fn(),
}));
vi.mock('../../services/invoiceService', () => ({ issueInvoice: vi.fn() }));
vi.mock('../../services/invoicePdf', () => ({ sendInvoiceEmail: vi.fn() }));
vi.mock('../../services/billingDocumentAudit', () => ({ auditBillingDocument: vi.fn() }));
vi.mock('../../services/sentry', () => ({ captureException: vi.fn() }));
vi.mock('../../db', () => ({
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn((fn: () => unknown) => fn()),
}));
vi.mock('../../middleware/auth', () => ({
  requireScope: () => async (c: any, next: any) => { c.set('auth', { scope: 'partner', principal: { kind: 'user_session' } }); return next(); },
  isInteractiveUserSession: (auth: any) => auth.principal.kind === 'user_session',
  requirePermission: () => async (_c: any, next: any) => next(),
}));
vi.mock('./contracts', () => ({
  contractActorFrom: vi.fn(() => ({ userId: 'u1', partnerId: 'p1', accessibleOrgIds: null })),
  handleContractError: vi.fn((c: any) => c.json({ error: 'boom' }, 500)),
}));

import { contractGenerateRoutes } from './generate';
import { generateDueInvoice, getContract } from '../../services/contractService';
import { issueInvoice } from '../../services/invoiceService';
import { sendInvoiceEmail } from '../../services/invoicePdf';
import { auditBillingDocument } from '../../services/billingDocumentAudit';

const ID = '11111111-1111-1111-1111-111111111111';
const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['o1'] };

function generate(earlyDate?: string) {
  return contractGenerateRoutes.request(`/${ID}/generate${earlyDate ? '?earlyBillingAt=' + earlyDate : ''}`, { method: 'POST' });
}

describe('POST /contracts/:id/generate response', () => {
  beforeEach(() => { vi.clearAllMocks(); (getContract as any).mockResolvedValue({ contract: { id: ID, orgId: 'o1' } }); });

  it('does not leak the internal actor object', async () => {
    (generateDueInvoice as any).mockResolvedValue({ generated: true, invoiceId: 'inv-1', autoIssue: false, actor });
    const res = await generate();
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({ generated: true, invoiceId: 'inv-1' });
    expect(body.data).not.toHaveProperty('actor');
    expect(JSON.stringify(body)).not.toContain('accessibleOrgIds');
  });

  it('issues and emails an explicitly generated early invoice exactly as a normal one', async () => {
    vi.mocked(generateDueInvoice).mockResolvedValue({ generated: true, invoiceId: 'inv-early', autoIssue: true, actor } as never);
    const res = await generate('2026-12-20');
    expect(res.status).toBe(200);
    expect(issueInvoice).toHaveBeenCalledExactlyOnceWith('inv-early', actor);
    expect(sendInvoiceEmail).toHaveBeenCalledExactlyOnceWith('inv-early', actor);
    expect(auditBillingDocument).toHaveBeenCalledWith(expect.anything(), 'contract', 'generate_early',
      { id: ID, orgId: 'o1' }, { scheduledBillingAt: '2026-12-20', invoiceId: 'inv-early' });
    expect((await res.json()).data).toMatchObject({ generated: true, emailSent: true });
  });

  it('does not issue, email or audit if the early request did not create an invoice', async () => {
    vi.mocked(generateDueInvoice).mockResolvedValue({ generated: false, autoIssue: false, skipped: 'already_billed' } as never);
    const res = await generate('2026-12-20');
    expect(res.status).toBe(200);
    expect(issueInvoice).not.toHaveBeenCalled();
    expect(sendInvoiceEmail).not.toHaveBeenCalled();
    expect(auditBillingDocument).not.toHaveBeenCalled();
  });

  it('still uses the actor for auto-issue + email, but strips it from the response', async () => {
    (generateDueInvoice as any).mockResolvedValue({ generated: true, invoiceId: 'inv-1', autoIssue: true, actor });
    const res = await generate();
    const body = await res.json();
    expect(issueInvoice).toHaveBeenCalledWith('inv-1', actor);
    expect(sendInvoiceEmail).toHaveBeenCalledWith('inv-1', actor);
    expect(body.data).toMatchObject({ emailSent: true });
    expect(body.data).not.toHaveProperty('actor');
  });
});
