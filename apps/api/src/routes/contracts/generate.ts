import { Hono } from 'hono';
import { zValidator } from '../../lib/validation';
import { z } from 'zod';
import { requireScope, requirePermission, isInteractiveUserSession, type AuthContext } from '../../middleware/auth';
import { PERMISSIONS } from '../../services/permissions';
import { getContract, generateDueInvoice } from '../../services/contractService';
import { issueInvoice } from '../../services/invoiceService';
import { sendInvoiceEmail } from '../../services/invoicePdf';
import { captureException } from '../../services/sentry';
import { runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { contractActorFrom, handleContractError } from './contracts';
import { ContractServiceError } from '../../services/contractTypes';
import { canMutateOrgWideGovernance } from '../../services/siteCeilingAccess';
import { auditBillingDocument } from '../../services/billingDocumentAudit';

export const contractGenerateRoutes = new Hono();
const scopes = requireScope('partner', 'system');
const managePerm = requirePermission(PERMISSIONS.CONTRACTS_MANAGE.resource, PERMISSIONS.CONTRACTS_MANAGE.action);
const idParam = z.object({ id: z.string().guid() });
const generateQuery = z.object({ earlyBillingAt: z.string().date().optional() });

contractGenerateRoutes.post('/:id/generate', scopes, managePerm, zValidator('param', idParam), zValidator('query', generateQuery), async (c) => {
  try {
    const id = c.req.valid('param').id;
    const { earlyBillingAt } = c.req.valid('query');
    const caller = contractActorFrom(c);
    if (earlyBillingAt !== undefined) {
      // This opt-in is interactive only, never an API key, agent or flow.
      const auth = c.get('auth') as AuthContext;
      if (!isInteractiveUserSession(auth) || !canMutateOrgWideGovernance(auth)) {
        throw new ContractServiceError('Early generation requires an unrestricted technician session', 403, 'EARLY_GENERATION_FORBIDDEN');
      }
    }
    // Authorize: verify the caller can see this contract (404/403 gate).
    const authorized = await getContract(id, caller);
    // Execute generation under system scope (generateDueInvoice runs its own
    // DB writes that must bypass per-request RLS context). This is one
    // all-or-nothing transaction containing only fast DB writes.
    const result = await runOutsideDbContext(() =>
      withSystemDbAccessContext(() => earlyBillingAt === undefined
        ? generateDueInvoice(id)
        : generateDueInvoice(id, new Date(), { expectedBillingAt: earlyBillingAt, actor: caller }))
    );
    if (earlyBillingAt !== undefined && result.generated && result.invoiceId) {
      auditBillingDocument(c, 'contract', 'generate_early', authorized.contract, {
        scheduledBillingAt: earlyBillingAt, invoiceId: result.invoiceId,
      });
    }

    // Post-commit, best-effort auto-issue + email — done OUTSIDE the billing
    // transaction (PDF render + SMTP must not hold a DB connection or roll back
    // the bill). A send failure leaves a correctly-claimed (issued-or-draft)
    // invoice; we still return success to the client and note the email status.
    // issueInvoice begins with a read (getOwnedInvoiceOr404) that requires an
    // ambient db context — without one it connects as breeze_app with no GUC and
    // the RLS policy returns false, making the invoice invisible. Wrap in a fresh
    // system context (outside the already-committed billing txn) so reads resolve.
    let emailSent: boolean | undefined;
    if (result.generated && result.autoIssue && result.invoiceId && result.actor) {
      try {
        await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
          await issueInvoice(result.invoiceId!, result.actor!);
          await sendInvoiceEmail(result.invoiceId!, result.actor!);
        }));
        emailSent = true;
      } catch (err) {
        emailSent = false;
        console.error('[contracts/generate] post-commit issue/send failed', `invoiceId=${result.invoiceId}`, err instanceof Error ? err.message : err);
        captureException(err instanceof Error ? err : new Error(String(err)));
      }
    }
    // `result.priceBookGaps` (wave 3, #3775) rides along so the manual
    // "generate now" UI can show which catalog lines were billed at the contract
    // snapshot for want of a price in the contract's currency.
    // `actor` (userId / partnerId / accessibleOrgIds) is internal: it only
    // drives the issue/email calls above and must not reach the client.
    const { actor: _actor, ...publicResult } = result;
    return c.json({ data: emailSent === undefined ? publicResult : { ...publicResult, emailSent } });
  } catch (err) { return handleContractError(c, err); }
});
