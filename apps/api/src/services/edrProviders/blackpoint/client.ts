import { z } from 'zod';
import { EdrProviderRequestError, type EdrErrorScope, type EdrRateLimiter, type GuardedFetch } from '../types';

export const BLACKPOINT_HOST_ALLOWLIST = ['api.blackpointcyber.com'] as const;
const BASE_URL = 'https://api.blackpointcyber.com';
const PAGE_SIZE = 50;
const MAX_PAGES = 100;
const TIMEOUT_MS = 30_000;

// The API uses opaque IDs. Header values must not contain control characters or whitespace.
const id = z.string().min(1).max(128).regex(/^[\x21-\x7e]+$/);
const str = z.string().nullish();
const strings = z.array(z.string()).nullish();
const bool = z.boolean().nullish();
const count = z.number().int().nonnegative();

export const blackpointCredentials = z.object({
  apiKey: z.string().trim().min(1).max(4096).regex(/^[\x21-\x7e]+$/),
}).strict();

const tenantSchema = z.object({ id, name: str, accountId: id, type: str });
const sourceSchema = z.object({ id: id.nullish(), externalId: str, type: str });
const assetSchema = z.object({
  id, tenantId: id, assetClass: z.literal('DEVICE'),
  hostname: str, fqdns: strings, hardwareSerial: str, macs: strings, ips: strings,
  osName: str, osVersion: str, platform: str, osDetails: str,
  agentVersion: str, agentLastSeenOn: str, lastSeenOn: str, updatedOn: str,
  windowsDefenderEnabled: bool, firewallEnabled: bool, encrypted: bool,
  osIsEol: bool, osUpdatesEnabled: bool,
  sources: z.array(sourceSchema).nullish(),
});
const alertGroupSchema = z.object({
  id, customerId: id, status: z.string(), riskScore: z.number().finite().nullish(),
  alertCount: count.nullish(), alertTypes: strings, ticketId: str, created: str, updated: str,
  alert: z.object({ customerId: id, deviceId: str, ruleName: str, dataset: str }).nullish(),
});
const pagedSchema = z.object({
  data: z.array(z.unknown()),
  meta: z.object({ currentPage: count, totalItems: count, pageSize: count, totalPages: count }),
});
const groupPageSchema = z.object({ items: z.array(z.unknown()), total: count, skip: count, take: count });

export type BlackpointTenant = z.infer<typeof tenantSchema>;
export type BlackpointAsset = z.infer<typeof assetSchema>;
export type BlackpointAlertGroup = z.infer<typeof alertGroupSchema>;
export type BlackpointStatus = 'OPEN' | 'RESOLVED';

function failure(message: string, scope: EdrErrorScope, code = 'malformed_response', reauth = false, retryAfterMs?: number) {
  return new EdrProviderRequestError(message, { code, scope, reauth, retryAfterMs });
}

function retryAfter(headers: Headers): number {
  const raw = headers.get('retry-after');
  if (!raw) return 5_000;
  const n = /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - Date.now();
  return Number.isFinite(n) ? Math.max(0, Math.min(120_000, n)) : 5_000;
}

/** Fixed-host, read-only API client. Never emit vendor response bodies or credential values. */
export class BlackpointClient {
  constructor(private readonly options: {
    creds: z.infer<typeof blackpointCredentials>;
    fetch: GuardedFetch;
    limiter: EdrRateLimiter;
  }) {}

  private async get(path: '/v1/tenants/' | '/v1/assets/' | '/v1/alert-groups', query: URLSearchParams, tenant?: string): Promise<unknown> {
    const scope = tenant === undefined ? 'connection' : 'tenant';
    const label = `Blackpoint GET ${path}`;
    if (tenant !== undefined && !id.safeParse(tenant).success) {
      throw failure(`${label}: invalid tenant identifier`, 'tenant', 'invalid_vendor_id');
    }
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.options.creds.apiKey}`,
      Accept: 'application/json',
    };
    if (tenant !== undefined) headers['x-tenant-id'] = tenant;
    await this.options.limiter.acquire();
    let response: Awaited<ReturnType<GuardedFetch>>;
    try {
      response = await this.options.fetch(`${BASE_URL}${path}?${query.toString()}`, {
        method: 'GET', headers, timeoutMs: TIMEOUT_MS,
      });
    } catch (error) {
      if (error instanceof EdrProviderRequestError) throw error;
      throw failure(`${label}: request failed`, scope, 'vendor_error');
    }
    const status = response.status;
    if (status === 401 && scope === 'connection') throw failure(`${label}: HTTP 401`, scope, 'auth', true);
    if (status === 401 || status === 403) throw failure(`${label}: HTTP ${status}`, scope, 'forbidden');
    if (status === 429) throw failure(`${label}: HTTP 429`, 'connection', 'rate_limited', false, retryAfter(response.headers));
    if (status !== 200) throw failure(`${label}: HTTP ${status}`, scope, 'vendor_error');
    try {
      return JSON.parse(await response.text()) as unknown;
    } catch {
      throw failure(`${label}: malformed JSON`, scope);
    }
  }

  private async listPaged<T extends { id: string }>(path: '/v1/tenants/' | '/v1/assets/', schema: z.ZodType<T>, tenant?: string): Promise<T[]> {
    const scope = tenant === undefined ? 'connection' : 'tenant';
    const bad = () => failure(`Blackpoint GET ${path}: incomplete or malformed pagination`, scope);
    const rows = new Map<string, T>();
    let total: number | undefined;
    let pages: number | undefined;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const query = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE) });
      if (tenant !== undefined) query.set('class', 'DEVICE');
      const parsed = pagedSchema.safeParse(await this.get(path, query, tenant));
      if (!parsed.success) throw bad();
      const { meta, data } = parsed.data;
      total ??= meta.totalItems;
      pages ??= meta.totalPages;
      if (meta.currentPage !== page || meta.totalItems !== total || meta.totalPages !== pages || meta.pageSize < 1 || pages > MAX_PAGES || data.length > meta.pageSize) throw bad();
      for (const item of data) {
        const parsedItem = schema.safeParse(item);
        if (!parsedItem.success || rows.has(parsedItem.data.id)) throw bad();
        rows.set(parsedItem.data.id, parsedItem.data);
      }
      if (rows.size > total) throw bad();
      if (page >= pages) {
        if (rows.size !== total) throw bad();
        return [...rows.values()];
      }
      if (!data.length || rows.size >= total) throw bad();
    }
    throw bad();
  }

  listTenants(): Promise<BlackpointTenant[]> {
    return this.listPaged('/v1/tenants/', tenantSchema);
  }

  async listAssets(tenant: string): Promise<BlackpointAsset[]> {
    const rows = await this.listPaged('/v1/assets/', assetSchema, tenant);
    if (rows.some((row) => row.tenantId !== tenant)) throw failure('Blackpoint assets: tenant mismatch', 'tenant', 'tenant_mismatch');
    return rows;
  }

  async listAlertGroups(tenant: string, status: BlackpointStatus): Promise<BlackpointAlertGroup[]> {
    const bad = () => failure('Blackpoint GET /v1/alert-groups: incomplete or malformed pagination', 'tenant');
    const rows = new Map<string, BlackpointAlertGroup>();
    let total: number | undefined;
    let skip = 0;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const query = new URLSearchParams({ skip: String(skip), take: String(PAGE_SIZE), status });
      const parsed = groupPageSchema.safeParse(await this.get('/v1/alert-groups', query, tenant));
      if (!parsed.success) throw bad();
      const data = parsed.data;
      total ??= data.total;
      if (data.total !== total || data.skip !== skip || data.take < 1 || data.items.length > data.take) throw bad();
      for (const item of data.items) {
        const parsedItem = alertGroupSchema.safeParse(item);
        if (!parsedItem.success) throw bad();
        const group = parsedItem.data;
        // Do not ingest any cross-tenant group or nested representative alert.
        if (group.customerId !== tenant || (group.alert && group.alert.customerId !== tenant)) {
          throw failure('Blackpoint alert groups: tenant mismatch', 'tenant', 'tenant_mismatch');
        }
        if (group.status !== status || rows.has(group.id)) throw bad();
        rows.set(group.id, group);
      }
      skip += data.items.length;
      if (skip > total) throw bad();
      if (skip === total) return [...rows.values()];
      if (!data.items.length) throw bad();
    }
    throw bad();
  }
}
