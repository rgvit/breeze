import { createHash } from 'node:crypto';
import { normalizeMacs, osPlatformFromName } from '../normalize';
import type { VendorEdrDetection, VendorEdrEndpoint, VendorEdrTenant } from '../types';
import type { BlackpointAlertGroup, BlackpointAsset, BlackpointTenant } from './client';

// Breeze endpoint/detection uniqueness is connection-wide; Blackpoint IDs have not
// yet been proven globally unique across tenants. Hash the pair without truncation.
export function blackpointId(tenant: string, id: string): string {
  return `bp:${createHash('sha256').update(JSON.stringify([tenant, id])).digest('hex')}`;
}

/** Do not turn ambiguous or invalid vendor timestamps into authoritative observations. */
function blackpointTimestamp(value: string | null | undefined): Date | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1 || month > 12 || day < 1 || day > (days[month - 1] ?? 0) ||
      Number(value.slice(11, 13)) > 23) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms) : null;
}

function clean(value: string | null | undefined, max = 255): string | null {
  return value?.trim().slice(0, max) || null;
}

export function toVendorTenant(tenant: BlackpointTenant): VendorEdrTenant {
  return {
    vendorTenantId: tenant.id, name: clean(tenant.name) ?? tenant.id,
    tenantType: clean(tenant.type), parentId: null, externalCode: null, apiHost: null,
  };
}

/** A scanner-discovered device is not evidence of installed endpoint protection. */
export function hasAgentEvidence(asset: BlackpointAsset): boolean {
  return asset.sources?.some((source) => source.type === 'AGENTENDPOINT') === true
    || (clean(asset.agentVersion) !== null && blackpointTimestamp(asset.agentLastSeenOn) !== null);
}

/** The heartbeat is meaningful, but Blackpoint's online/health state semantics are not verified. */
export function toEndpoint(asset: BlackpointAsset): VendorEdrEndpoint {
  const hostname = clean(asset.hostname);
  const fqdns = (asset.fqdns ?? []).map((value) => clean(value)).filter((value): value is string => !!value && value.includes('.'));
  const fqdn = [...new Set(fqdns.map((value) => value.toLowerCase().replace(/\.$/, '')))].sort();
  const osName = clean(asset.osName) ?? clean(asset.osDetails);
  const heartbeat = blackpointTimestamp(asset.agentLastSeenOn);
  return {
    vendorEndpointId: blackpointId(asset.tenantId, asset.id), vendorTenantId: asset.tenantId,
    hostname, fqdn: fqdn.length === 1 ? fqdn[0]! : null,
    serialNumber: clean(asset.hardwareSerial, 128), macAddresses: normalizeMacs(asset.macs).slice(0, 16),
    ipAddresses: [...new Set((asset.ips ?? []).map((ip) => ip.trim()).filter(Boolean))].slice(0, 16),
    osPlatform: osPlatformFromName(osName ?? asset.platform), osName,
    endpointType: osName && /server/i.test(osName) ? 'server' : 'unknown',
    agentVersion: clean(asset.agentVersion), lastSeenAt: heartbeat,
    health: 'unknown', online: null, isolationState: 'unknown', tamperProtection: null, policyName: null,
    // Only retain the documented observations, not the full vendor payload, source
    // tokens/install URLs, or unrelated personal information. Null means unknown.
    raw: {
      assetId: asset.id,
      agentLastSeenOn: heartbeat?.toISOString() ?? null,
      assetLastSeenOn: blackpointTimestamp(asset.lastSeenOn)?.toISOString() ?? null,
      assetUpdatedOn: blackpointTimestamp(asset.updatedOn)?.toISOString() ?? null,
      sourceTypes: [...new Set((asset.sources ?? []).map((s) => s.type).filter((s): s is string => typeof s === 'string'))].slice(0, 16),
      windowsDefenderEnabled: asset.windowsDefenderEnabled ?? null,
      firewallEnabled: asset.firewallEnabled ?? null,
      encrypted: asset.encrypted ?? null,
      osIsEol: asset.osIsEol ?? null,
      osUpdatesEnabled: asset.osUpdatesEnabled ?? null,
    },
  };
}

/** A group may grow or contain many alerts. Breeze attribution is sticky, and the
 * nested deviceId's relationship to the asset ID has not yet been established.
 * Keep groups tenant-scoped until vendor semantics are verified. */
export function toDetection(group: BlackpointAlertGroup, tenant: string): VendorEdrDetection {
  return {
    vendorDetectionId: blackpointId(tenant, group.id), vendorKind: 'alert', vendorTenantId: tenant,
    vendorEndpointId: null,
    // No documented risk-score to severity thresholds; preserve the original score.
    severity: 'unknown', vendorSeverity: group.riskScore == null ? null : String(group.riskScore),
    status: group.status === 'OPEN' ? 'open' : group.status === 'RESOLVED' ? 'resolved' : 'unknown',
    vendorStatus: clean(group.status), title: clean(group.alert?.ruleName) ?? 'Blackpoint SOC alert group',
    category: clean(group.alert?.dataset), threatName: null, filePath: null, processName: null, mitreTechniques: [],
    detectedAt: blackpointTimestamp(group.created), lastVendorUpdateAt: blackpointTimestamp(group.updated),
    // Updated is not necessarily resolved-at. Do not manufacture a resolution timestamp.
    resolvedAt: null, vendorRef: group.id, groupKey: blackpointId(tenant, group.id),
    details: { alertGroupId: group.id, riskScore: group.riskScore ?? null, alertCount: group.alertCount ?? null },
  };
}
