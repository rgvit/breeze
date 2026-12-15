import type { EdrAdapterContext, EdrProviderAdapter } from '../types';
import { EdrProviderRequestError } from '../types';
import { BLACKPOINT_HOST_ALLOWLIST, BlackpointClient, blackpointCredentials } from './client';
import type { BlackpointTenant } from './client';
import { hasAgentEvidence, toDetection, toEndpoint, toVendorTenant } from './normalize';

function clientFor(ctx: EdrAdapterContext): BlackpointClient {
  const parsed = blackpointCredentials.safeParse(ctx.creds);
  if (!parsed.success) {
    throw new EdrProviderRequestError('Blackpoint credentials are invalid', { code: 'config', reauth: false, scope: 'connection' });
  }
  return new BlackpointClient({ creds: parsed.data, fetch: ctx.fetch, limiter: ctx.limiter });
}

function accountId(tenants: BlackpointTenant[]): string {
  const ids = new Set(tenants.map((tenant) => tenant.accountId));
  if (ids.size !== 1) {
    // Do not invent root identity from a credential or allow a connection to
    // silently change account with a rotated key. Confirm on the staging tenant.
    throw new EdrProviderRequestError('Blackpoint account identity could not be established from tenant inventory', {
      code: 'malformed_response', reauth: false, scope: 'connection',
    });
  }
  return [...ids][0]!;
}

function managedAssets(ctx: EdrAdapterContext, tenant: string) {
  const key = `blackpoint:assets:${tenant}`;
  const cached = ctx.runCache.get(key);
  if (cached) return cached as ReturnType<BlackpointClient['listAssets']>;
  const rows = clientFor(ctx).listAssets(tenant).then((assets) => assets.filter(hasAgentEvidence));
  ctx.runCache.set(key, rows);
  return rows;
}

export const blackpointAdapter: EdrProviderAdapter = {
  key: 'blackpoint',
  label: 'Blackpoint Cyber',
  credentialsSchema: blackpointCredentials,
  credentialFields: [{ name: 'apiKey', label: 'API key', secret: true, required: true }],
  baseUrlPolicy: null,
  hostAllowlist: BLACKPOINT_HOST_ALLOWLIST,
  capabilities: {
    tenantModel: 'partner', perTenantHost: false, detectionDelivery: 'poll',
    // Full OPEN + RESOLVED snapshots on each poll; replay delivers explicitly
    // updated group states. No claim of an unsupported vendor change cursor.
    detectionStatusModel: 'delta_with_updates',
    actions: [], installer: 'none', endpointIdentifiers: ['hostname', 'fqdn', 'mac', 'serial'],
    // Provisional conservative budget; vendor limits have not been verified.
    requestBudget: { perSecond: 1, perMinute: 30 },
    defaultIntervals: { detectionsMinutes: 30, inventoryMinutes: 60 },
    maxActionTargets: 1, firstSyncLookbackDays: 30, tenantFetchConcurrency: 1,
    estimatedCalls: { perTenantDetection: 4, perTenantInventory: 2, perConnectionOverhead: 2 },
  },

  async testConnection(ctx) {
    try {
      const tenants = await clientFor(ctx).listTenants();
      const rootId = accountId(tenants);
      return {
        ok: true, rootId, rootName: 'Blackpoint Cyber', rootType: 'partner', tenantCount: tenants.length,
        capabilityNotes: ['Read-only; tenant inventory verified. Scoped asset and SOC access are validated during synchronization.',
          'Risk-score severity thresholds, complete status vocabulary and agent health semantics require vendor validation.'],
      };
    } catch (error) {
      if (error instanceof EdrProviderRequestError) return { ok: false, error: error.message, reauth: error.reauth };
      throw error;
    }
  },

  async listTenants(ctx, root) {
    const tenants = await clientFor(ctx).listTenants();
    if (accountId(tenants) !== root.id) {
      throw new EdrProviderRequestError('Blackpoint account identity changed', { code: 'account_changed', reauth: false, scope: 'connection' });
    }
    return tenants.map(toVendorTenant);
  },

  async listEndpoints(ctx, tenant) {
    const assets = await managedAssets(ctx, tenant.vendorTenantId);
    const inventoryObservedAt = new Date().toISOString();
    return assets.map((asset) => {
      const normalized = toEndpoint(asset);
      normalized.raw.inventoryObservedAt = inventoryObservedAt;
      return normalized;
    });
  },

  async countEndpoints(ctx, tenant) {
    return (await managedAssets(ctx, tenant.vendorTenantId)).length;
  },

  async listDetections(ctx, tenant, _cursor, _now) {
    const vendorTenantId = tenant.vendorTenantId;
    const client = clientFor(ctx);
    const open = await client.listAlertGroups(vendorTenantId, 'OPEN');
    const solved = await client.listAlertGroups(vendorTenantId, 'RESOLVED');
    const ids = new Set(open.map((group) => group.id));
    // An alert changed status mid-snapshot: do not arbitrarily choose a winner.
    if (solved.some((group) => ids.has(group.id))) {
      throw new EdrProviderRequestError('Blackpoint alert groups changed during pagination', {
        code: 'malformed_response', reauth: false, scope: 'tenant',
      });
    }
    const groups = [...open, ...solved];
    return {
      detections: groups.map((group) => toDetection(group, vendorTenantId)),
      cursor: null,
      // Every group in the two verified status buckets is polled and replayed.
      // Missing groups are never closed. Until the complete status vocabulary
      // is verified, don't let an empty list read as an authoritative all-clear.
      warnings: ['Blackpoint: OPEN and RESOLVED alert groups synchronized; other status buckets are unverified.'],
    };
  },
};
