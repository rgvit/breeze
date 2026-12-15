import { describe, expect, it, vi } from 'vitest';
import type { EdrAdapterContext, GuardedFetch } from '../types';
import { blackpointAdapter as adapter } from './adapter';

const tenant = { vendorTenantId: 'tenant-a', apiHost: null };
const root = { id: 'account-a', type: 'partner' };
const page = (data: unknown[]) => ({ data, meta: { currentPage: 1, totalItems: data.length, pageSize: 50, totalPages: 1 } });
const groups = (items: unknown[]) => ({ items, total: items.length, skip: 0, take: 50 });
const now = new Date('2026-10-02T00:00:00Z');

function context(respond: (url: URL, init: Parameters<GuardedFetch>[1]) => { status?: number; data: unknown }) {
  const fetch: GuardedFetch = vi.fn(async (rawUrl, init) => {
    const reply = respond(new URL(rawUrl), init);
    return { status: reply.status ?? 200, headers: new Headers(), text: async () => JSON.stringify(reply.data) };
  });
  const ctx: EdrAdapterContext = { creds: { apiKey: 'synthetic-key-for-unit-tests' }, baseUrl: null, region: null,
    fetch, limiter: { acquire: async () => {} }, runCache: new Map() };
  return ctx;
}

describe('Blackpoint adapter', () => {
  it('declares a partner-scoped read-only integration with no side effects', () => {
    expect(adapter.capabilities).toMatchObject({ tenantModel: 'partner', perTenantHost: false, actions: [], installer: 'none', detectionDelivery: 'poll' });
    expect(adapter.performAction).toBeUndefined();
    expect(adapter.registerPush).toBeUndefined();
    expect(adapter.baseUrlPolicy).toBeNull();
  });

  it('derives stable root identity from vendor account, not API key', async () => {
    const ctx = context(() => ({ data: page([{ id: 'tenant-a', accountId: 'account-a', name: 'Example A' }, { id: 'tenant-b', accountId: 'account-a', name: 'Example B' }]) }));
    expect(await adapter.testConnection(ctx)).toMatchObject({ ok: true, rootId: 'account-a', tenantCount: 2 });
    expect(await adapter.listTenants(ctx, root)).toHaveLength(2);
    await expect(adapter.listTenants(ctx, { ...root, id: 'another-account' })).rejects.toMatchObject({ scope: 'connection', code: 'account_changed' });
    const multi = context(() => ({ data: page([{ id: 'tenant-a', accountId: 'a' }, { id: 'tenant-b', accountId: 'b' }]) }));
    expect(await adapter.testConnection(multi)).toMatchObject({ ok: false, reauth: false });
  });

  it('counts only managed endpoints and memoizes one inventory list per tenant per run', async () => {
    const ctx = context((_url, init) => ({ data: page([
      { assetClass: 'DEVICE', id: 'managed', tenantId: init.headers['x-tenant-id'], sources: [{ type: 'AGENTENDPOINT' }] },
      { assetClass: 'DEVICE', id: 'discovered', tenantId: init.headers['x-tenant-id'], sources: [{ type: 'BLACKPOINTAGENTNETWORKSCAN' }] },
    ]) }));
    expect(await adapter.countEndpoints!(ctx, tenant)).toBe(1);
    const endpoints = await adapter.listEndpoints(ctx, tenant);
    expect(endpoints).toHaveLength(1);
    expect(endpoints[0]!.raw).toMatchObject({ assetId: 'managed', inventoryObservedAt: expect.any(String) });
    expect(ctx.fetch).toHaveBeenCalledTimes(1);
    await adapter.listEndpoints(ctx, { vendorTenantId: 'tenant-b', apiHost: null });
    expect(ctx.fetch).toHaveBeenCalledTimes(2);
  });

  it('replays explicit OPEN and RESOLVED states with stable IDs, never closes missing groups', async () => {
    let resolved = false;
    const ctx = context((url) => {
      const status = url.searchParams.get('status');
      const items = status === (resolved ? 'RESOLVED' : 'OPEN') ? [{ id: 'group-a', customerId: tenant.vendorTenantId, status }] : [];
      return { data: groups(items) };
    });
    const first = await adapter.listDetections(ctx, tenant, null, now);
    expect(first.detections).toHaveLength(1);
    expect(first.detections[0]!.status).toBe('open');
    resolved = true;
    const second = await adapter.listDetections(ctx, tenant, first.cursor, now);
    expect(second.detections[0]).toMatchObject({ vendorDetectionId: first.detections[0]!.vendorDetectionId, status: 'resolved' });
    const missing = context(() => ({ data: groups([]) }));
    expect((await adapter.listDetections(missing, tenant, null, now)).detections).toEqual([]);
  });

  it('fails instead of reporting an empty successful state when a required status bucket is denied', async () => {
    const ctx = context((url) => url.searchParams.get('status') === 'RESOLVED' ? { status: 403, data: {} } : { data: groups([]) });
    await expect(adapter.listDetections(ctx, tenant, null, now)).rejects.toMatchObject({ scope: 'tenant', code: 'forbidden' });
  });

  it('does not choose between conflicting group states across snapshots', async () => {
    const ctx = context((url) => ({ data: groups([{ id: 'group-a', customerId: tenant.vendorTenantId, status: url.searchParams.get('status') }]) }));
    await expect(adapter.listDetections(ctx, tenant, null, now)).rejects.toMatchObject({ scope: 'tenant', code: 'malformed_response' });
  });
});
