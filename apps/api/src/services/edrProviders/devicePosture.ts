import { and, asc, eq, inArray, type SQL } from 'drizzle-orm';
import { db } from '../../db';
import { edrEndpoints } from '../../db/schema';
import { edrOrgCondition, type EdrReadScope } from './read';
import { projectBlackpointPosture, type BlackpointEndpointPosture } from './blackpointPosture';

const MAX_ENDPOINTS = 25;

export function canReadDevicePosture(scope: EdrReadScope, deviceId: string): boolean {
  // The caller resolves site restrictions to device ids before invoking us.
  // Fail closed if a site axis was supplied without the resolved allowlist.
  if (scope.allowedSiteIds !== null && scope.allowedDeviceIds === null) return false;
  return scope.allowedDeviceIds === null || scope.allowedDeviceIds.includes(deviceId);
}

/** Exact, linked device only. Never apply the detection site predicate (it
 * intentionally admits never-linked findings, which this endpoint read must not). */
export function buildDevicePostureCondition(
  scope: EdrReadScope,
  q: { orgId?: string; deviceId: string },
): SQL | undefined {
  const org = edrOrgCondition(scope.auth, q.orgId, edrEndpoints.orgId);
  if (!canReadDevicePosture(scope, q.deviceId)) return undefined;
  return and(
    org,
    eq(edrEndpoints.provider, 'blackpoint'),
    eq(edrEndpoints.breezeDeviceId, q.deviceId),
    scope.allowedDeviceIds !== null ? inArray(edrEndpoints.breezeDeviceId, scope.allowedDeviceIds) : undefined,
  );
}

export async function getDeviceEdrPosture(
  scope: EdrReadScope,
  q: { orgId?: string; deviceId: string },
  now = new Date(),
): Promise<{ endpoints: BlackpointEndpointPosture[]; truncated: boolean }> {
  const where = buildDevicePostureCondition(scope, q);
  if (!where) return { endpoints: [], truncated: false };

  // The normal caller-scoped DB context keeps RLS in force. No partner-table
  // join is needed (org tokens cannot read edr_connections/edr_tenants).
  const rows = await db.select({
    vendorRaw: edrEndpoints.vendorRaw,
    agentVersion: edrEndpoints.agentVersion,
  }).from(edrEndpoints).where(where).orderBy(asc(edrEndpoints.id)).limit(MAX_ENDPOINTS + 1);

  return {
    endpoints: rows.slice(0, MAX_ENDPOINTS).map((row) => projectBlackpointPosture(row, now)),
    truncated: rows.length > MAX_ENDPOINTS,
  };
}
