import { describe, expect, it } from 'vitest';
import type { BlackpointAlertGroup, BlackpointAsset } from './client';
import { blackpointId, hasAgentEvidence, toDetection, toEndpoint, toVendorTenant } from './normalize';

const tenantId = 'tenant-a';
const asset = (over: Partial<BlackpointAsset> = {}): BlackpointAsset => ({ id: 'asset-1', tenantId, assetClass: 'DEVICE', ...over });
const group = (over: Partial<BlackpointAlertGroup> = {}): BlackpointAlertGroup => ({ id: 'group-1', customerId: tenantId, status: 'OPEN', ...over });

describe('Blackpoint normalization', () => {
  it('uses deterministic tenant-namespaced IDs without collisions across tenants', () => {
    expect(blackpointId(tenantId, 'asset-1')).toEqual(blackpointId(tenantId, 'asset-1'));
    expect(blackpointId(tenantId, 'asset-1')).not.toEqual(blackpointId('tenant-b', 'asset-1'));
    expect(blackpointId('ab', 'c')).not.toEqual(blackpointId('a', 'bc'));
  });

  it('does not treat device discovery or a generic last-seen timestamp as agent evidence', () => {
    expect(hasAgentEvidence(asset({ lastSeenOn: '2026-10-01T12:00:00Z', sources: [{ type: 'BLACKPOINTAGENTNETWORKSCAN' }] }))).toBe(false);
    expect(hasAgentEvidence(asset({ agentVersion: '1.2.3' }))).toBe(false);
    expect(hasAgentEvidence(asset({ sources: [{ type: 'AGENTENDPOINT' }] }))).toBe(true);
    expect(hasAgentEvidence(asset({ agentVersion: '1.2.3', agentLastSeenOn: '2026-10-01T12:00:00Z' }))).toBe(true);
  });

  it('preserves actual agent heartbeat and reported posture, with missing data unknown', () => {
    const result = toEndpoint(asset({ hostname: 'PC01', fqdns: ['pc01.example.test'], osName: 'Windows 11',
      agentVersion: '1.2.3', agentLastSeenOn: '2026-10-01T12:00:00Z', lastSeenOn: '2026-10-01T13:00:00Z',
      windowsDefenderEnabled: false, firewallEnabled: true, encrypted: null, macs: ['AA-BB-CC-DD-EE-FF'] }));
    expect(result).toMatchObject({ hostname: 'PC01', fqdn: 'pc01.example.test', osPlatform: 'windows',
      macAddresses: ['aa:bb:cc:dd:ee:ff'], lastSeenAt: new Date('2026-10-01T12:00:00Z'), health: 'unknown', online: null,
      isolationState: 'unknown', raw: { windowsDefenderEnabled: false, firewallEnabled: true, encrypted: null, osIsEol: null, osUpdatesEnabled: null } });
    expect(toEndpoint(asset({ lastSeenOn: '2026-10-01T13:00:00Z' })).lastSeenAt).toBeNull();
  });

  it('keeps ambiguous or invalid vendor timestamps unknown instead of canonicalizing them', () => {
    expect(toEndpoint(asset({ agentLastSeenOn: '2026-10-01T12:00:00' })).lastSeenAt).toBeNull();
    expect(toEndpoint(asset({ agentLastSeenOn: '2026-02-30T12:00:00Z' })).lastSeenAt).toBeNull();
    expect(hasAgentEvidence(asset({ agentVersion: '1.2.3', agentLastSeenOn: '2026-10-01' }))).toBe(false);
    expect(toEndpoint(asset({ agentLastSeenOn: '2026-10-01T12:00:00-05:00' })).lastSeenAt)
      .toEqual(new Date('2026-10-01T17:00:00Z'));
  });

  it('uses no guessed severity or resolution timestamp; explicit resolution keeps the same ID', () => {
    const open = toDetection(group({ riskScore: 90 }), tenantId);
    const closed = toDetection(group({ status: 'RESOLVED', updated: '2026-10-01T12:00:00Z', riskScore: 90 }), tenantId);
    expect(open).toMatchObject({ status: 'open', severity: 'unknown', vendorSeverity: '90', resolvedAt: null });
    expect(closed).toMatchObject({ status: 'resolved', severity: 'unknown', resolvedAt: null, vendorDetectionId: open.vendorDetectionId });
    expect(toDetection(group({ status: 'UNRECOGNIZED' }), tenantId).status).toBe('unknown');
  });

  it('keeps groups unattributed until device ID and group membership semantics are established', () => {
    const alert = { customerId: tenantId, deviceId: 'asset-1', ruleName: 'Synthetic alert rule' };
    expect(toDetection(group({ alert, alertCount: 1 }), tenantId).vendorEndpointId).toBeNull();
    expect(toDetection(group({ alert, alertCount: 2 }), tenantId).vendorEndpointId).toBeNull();
  });

  it('maps tenant names as suggestions only and strips unneeded fields', () => {
    expect(toVendorTenant({ id: tenantId, accountId: 'account-a', name: 'Example tenant' })).toMatchObject({ vendorTenantId: tenantId, name: 'Example tenant', externalCode: null, apiHost: null });
  });
});
