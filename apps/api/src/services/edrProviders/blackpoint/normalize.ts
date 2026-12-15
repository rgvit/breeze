import { createHash } from 'node:crypto';
import { normalizeMacs, osPlatformFromName, parseVendorDate } from '../normalize';
import type { VendorEdrDetection, VendorEdrEndpoint, VendorEdrTenant } from '../types';
import type { BlackpointAlertGroup, BlackpointAsset, BlackpointTenant } from './client';

// Breeze endpoint/detection uniqueness is connection-wide; Blackpoint IDs have not
// yet been proven globally unique across tenants. Hash the pair without truncation.
export function blackpointId(tenant: string, id: string): string {
  return `bp:${createHash('sha256').update(JSON.stringify([tenant, id])).digest('hex')}`;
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
    || (clean(asset.agentVersion) !== null && parseVendorDate(asset.agentLastSeenOn) !== null);
}

/** The heartbeat is meaningful, but Blackpoint's online/health state semantics are not verified. */
export function toEndpoint(asset: BlackpointAsset): VendorEdrEndpoint {
  const hostname = clean(asset.hostname);
  const fqdns = (asset.fqdns ?? []).map((value) => clean(value)).filter((value): value is string => !!value && value.includes('.'));
  const fqdn = [...new Set(fqdns.map((value) => value.toLowerCase().replace(/\.$/, '')))].sort();
  const osName = clean(asset.osName) ?? clean(asset.osDetails);
  const heartbeat = parseVendorDate(asset.agentLastSeenOn);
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
      assetLastSeenOn: parseVendorDate(asset.lastSeenOn)?.toISOString() ?? null,
      assetUpdatedOn: parseVendorDate(asset.updatedOn)?.toISOString() ?? null,
      sourceTypes: [...new Set((asset.sources ?? []).map((s) => s.type).filter((s): s is string => typeof s === 'string'))].slice(0, 16),
      windowsDefenderEnabled: asset.windowsDefenderEnabled ?? null,
      firewallEnabled: asset.firewallEnabled ?? null,
      encrypted: asset.encrypted ?? null,
      osIsEol: asset.osIsEol ?? null,
      osUpdatesEnabled: asset.osUpdatesEnabled ?? null,
    },
  };
}

/** A group may contain many alerts. Only a one-alert group with an exact same-tenant
 * asset ID match is attributed; a representative alert cannot identify every target. */
export function toDetection(group: BlackpointAlertGroup, tenant: string, managedAssetIds: ReadonlySet<string>): VendorEdrDetection {
  const deviceId = group.alert?.deviceId;
  const endpoint = group.alertCount === 1 && deviceId && managedAssetIds.has(deviceId)
    ? blackpointId(tenant, deviceId) : null;
  return {
    vendorDetectionId: blackpointId(tenant, group.id), vendorKind: 'alert', vendorTenantId: tenant,
    vendorEndpointId: endpoint,
    // No documented risk-score to severity thresholds; preserve the original score.
    severity: 'unknown', vendorSeverity: group.riskScore == null ? null : String(group.riskScore),
    status: group.status === 'OPEN' ? 'open' : group.status === 'RESOLVED' ? 'resolved' : 'unknown',
    vendorStatus: clean(group.status), title: clean(group.alert?.ruleName) ?? 'Blackpoint SOC alert group',
    category: clean(group.alert?.dataset), threatName: null, filePath: null, processName: null, mitreTechniques: [],
    detectedAt: parseVendorDate(group.created), lastVendorUpdateAt: parseVendorDate(group.updated),
    // Updated is not necessarily resolved-at. Do not manufacture a resolution timestamp.
    resolvedAt: null, vendorRef: group.id, groupKey: blackpointId(tenant, group.id),
    details: { alertGroupId: group.id, riskScore: group.riskScore ?? null, alertCount: group.alertCount ?? null },
  };
}
