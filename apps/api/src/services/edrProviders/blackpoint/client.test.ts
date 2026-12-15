import { describe, expect, it, vi } from 'vitest';
import type { GuardedFetch } from '../types';
import { BLACKPOINT_HOST_ALLOWLIST, BlackpointClient, blackpointCredentials } from './client';

const key = 'synthetic-key-for-unit-tests';
const tenant = 'tenant-a';
const tenantRow = (id: string) => ({ id, name: 'Example tenant', accountId: 'account-a' });
const asset = (id: string, tenantId = tenant) => ({ id, tenantId, assetClass: 'DEVICE' });
const group = (id: string, customerId = tenant, status = 'OPEN') => ({ id, customerId, status });
const page = (data: unknown[], currentPage = 1, totalItems = data.length, totalPages = 1) =>
  ({ data, meta: { currentPage, totalItems, totalPages, pageSize: 50 } });
const groups = (items: unknown[], total = items.length, skip = 0) => ({ items, total, skip, take: 50 });
type Reply = { body: unknown; status?: number; headers?: Record<string, string> };

function client(replies: Reply[]) {
  const calls: Array<{ url: URL; init: Parameters<GuardedFetch>[1] }> = [];
  const fetch: GuardedFetch = vi.fn(async (url, init) => {
    const reply = replies[calls.length];
    calls.push({ url: new URL(url), init });
    if (!reply) throw new Error('unexpected request');
    return { status: reply.status ?? 200, headers: new Headers(reply.headers), text: async () => JSON.stringify(reply.body) };
  });
  const limiter = { acquire: vi.fn(async () => {}) };
  return { api: new BlackpointClient({ creds: { apiKey: key }, fetch, limiter }), calls, limiter };
}

describe('Blackpoint credential and read transport', () => {
  it('accepts one secret only and rejects whitespace/header injection', () => {
    expect(blackpointCredentials.safeParse({ apiKey: key }).success).toBe(true);
    for (const apiKey of ['', 'a\nb', 'a b']) expect(blackpointCredentials.safeParse({ apiKey }).success).toBe(false);
    expect(blackpointCredentials.safeParse({ apiKey: key, baseUrl: 'https://example.test' }).success).toBe(false);
  });

  it('uses fixed host, GET only, header-only key, and limiter per page', async () => {
    const { api, calls, limiter } = client([{ body: page([tenantRow('a')], 1, 2, 2) }, { body: page([tenantRow('b')], 2, 2, 2) }]);
    expect((await api.listTenants()).map((row) => row.id)).toEqual(['a', 'b']);
    expect(BLACKPOINT_HOST_ALLOWLIST).toEqual(['api.blackpointcyber.com']);
    expect(calls.map((call) => call.url.searchParams.get('page'))).toEqual(['1', '2']);
    for (const call of calls) {
      expect(call.url.origin).toBe('https://api.blackpointcyber.com');
      expect(call.url.pathname).toBe('/v1/tenants/');
      expect(call.url.toString()).not.toContain(key);
      expect(call.init).toMatchObject({ method: 'GET', headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' } });
      expect(call.init.headers['x-tenant-id']).toBeUndefined();
      expect(call.init.body).toBeUndefined();
    }
    expect(limiter.acquire).toHaveBeenCalledTimes(2);
  });

  it('scopes each DEVICE page and fails the entire list on a foreign tenant', async () => {
    const { api, calls } = client([{ body: page([asset('d1')], 1, 2, 2) }, { body: page([asset('d2', 'other')], 2, 2, 2) }]);
    await expect(api.listAssets(tenant)).rejects.toMatchObject({ code: 'tenant_mismatch', scope: 'tenant' });
    expect(calls.every((call) => call.init.headers['x-tenant-id'] === tenant && call.url.searchParams.get('class') === 'DEVICE')).toBe(true);
  });

  it('rejects malformed, duplicate, incomplete, or changing asset pages', async () => {
    const first = page([asset('d1')], 1, 2, 2);
    for (const second of [page([], 2, 2, 2), page([asset('d1')], 2, 2, 2), page([asset('d2')], 2, 3, 2), { data: [] }]) {
      await expect(client([{ body: first }, { body: second }]).api.listAssets(tenant)).rejects.toMatchObject({ code: 'malformed_response', scope: 'tenant' });
    }
  });

  it('rejects an invalid tenant header before any network request', async () => {
    const { api, calls } = client([]);
    await expect(api.listAssets('tenant\r\nx-tenant-id:other')).rejects.toMatchObject({ code: 'invalid_vendor_id' });
    expect(calls).toHaveLength(0);
  });

  it('uses skip/take with status filters and validates explicit tenant IDs', async () => {
    const { api, calls } = client([{ body: groups([group('g1')], 2) }, { body: groups([group('g2')], 2, 1) }]);
    expect((await api.listAlertGroups(tenant, 'OPEN')).map((row) => row.id)).toEqual(['g1', 'g2']);
    expect(calls.map((call) => call.url.searchParams.get('skip'))).toEqual(['0', '1']);
    expect(calls.every((call) => call.init.headers['x-tenant-id'] === tenant && call.url.searchParams.get('status') === 'OPEN')).toBe(true);
    for (const foreign of [group('g1', 'other'), { ...group('g1'), alert: { customerId: 'other' } }]) {
      await expect(client([{ body: groups([foreign]) }]).api.listAlertGroups(tenant, 'OPEN')).rejects.toMatchObject({ code: 'tenant_mismatch' });
    }
    await expect(client([{ body: groups([group('g1', tenant, 'RESOLVED')]) }]).api.listAlertGroups(tenant, 'OPEN')).rejects.toMatchObject({ code: 'malformed_response' });
  });

  it('treats empty successful lists differently from errors', async () => {
    await expect(client([{ body: groups([]) }]).api.listAlertGroups(tenant, 'OPEN')).resolves.toEqual([]);
    await expect(client([{ body: { error: key }, status: 403 }]).api.listAlertGroups(tenant, 'OPEN')).rejects.toMatchObject({ code: 'forbidden', scope: 'tenant', reauth: false, message: 'Blackpoint GET /v1/alert-groups: HTTP 403' });
    await expect(client([{ body: { error: key }, status: 401 }]).api.listTenants()).rejects.toMatchObject({ reauth: true, scope: 'connection' });
    await expect(client([{ body: { error: key }, status: 403 }]).api.listTenants()).rejects.toMatchObject({ reauth: false, scope: 'connection' });
    await expect(client([{ body: {}, status: 429, headers: { 'retry-after': '12' } }]).api.listTenants()).rejects.toMatchObject({ code: 'rate_limited', retryAfterMs: 12000 });
  });
});
