import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';

const mocks = vi.hoisted(() => ({
  select: vi.fn(), insert: vi.fn(), update: vi.fn(),
  audience: vi.fn(), tokens: vi.fn(), push: vi.fn(async () => {}),
}));
vi.mock('../db', () => ({
  db: { select: mocks.select, insert: mocks.insert, update: mocks.update },
  runOutsideDbContext: async (fn: () => Promise<unknown>) => fn(),
  withSystemDbAccessContext: async (fn: () => Promise<unknown>) => fn(),
  withDbTransaction: async (fn: () => Promise<unknown>) => fn(),
}));
vi.mock('./pamElevationNotifyQueries', () => ({ resolveElevationNoticeAudience: mocks.audience }));
vi.mock('./expoPush', () => ({
  getUserPushTokens: mocks.tokens, dispatchApprovalPushToTokens: mocks.push,
}));

import { fanOutAssistApprovals } from './pamAssistApprovals';

const elevation = {
  id: '10000000-0000-4000-8000-000000000001',
  orgId: '10000000-0000-4000-8000-000000000002',
  deviceId: '10000000-0000-4000-8000-000000000003',
  siteId: '10000000-0000-4000-8000-000000000004',
  subjectUsername: 'test-host', toolName: 'analyze_disk_usage', riskTier: 2,
};
const args = () => ({
  elevationId: elevation.id, orgId: elevation.orgId, deviceId: elevation.deviceId,
  expiresAt: new Date(Date.now() + 60_000),
});
function prepare(elevations: unknown[], existing: unknown[] = []) {
  // The first select is the correlated pending-execution subquery, then the
  // locked elevation lookup, followed by one existing-approval lookup/user.
  mocks.select.mockReturnValueOnce({
    from: () => ({ where: () => sql`select 1` }),
  }).mockReturnValueOnce({
    from: () => ({ where: () => ({ for: async () => elevations }) }),
  }).mockReturnValue({
    from: () => ({ where: () => ({ limit: async () => existing }) }),
  });
  let n = 0;
  const values = vi.fn((_row: Record<string, unknown>) => ({ returning: async () => [{ id: 'approval-' + (++n) }] }));
  mocks.insert.mockReturnValue({ values });
  return values;
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.audience.mockResolvedValue({ people: [{ id: 'tech-with-phone' }, { id: 'tech-without-phone' }] });
  mocks.tokens.mockImplementation(async (id: string) => id === 'tech-with-phone' ? [{ provider: 'fcm', token: 'test-token' }] : []);
  mocks.push.mockResolvedValue(undefined);
});

describe('Assist approval inbox fanout', () => {
  it('creates one PAM-linked row per eligible human, even without a phone; only the notifying phone gets push', async () => {
    const values = prepare([elevation]);
    await fanOutAssistApprovals(args());
    expect(mocks.audience).toHaveBeenCalledWith(elevation.orgId, elevation.siteId);
    expect(values).toHaveBeenCalledTimes(2);
    for (const [row] of values.mock.calls as unknown as Array<[Record<string, unknown>]>) {
      expect(row).toMatchObject({ elevationRequestId: elevation.id, riskTier: 'medium', status: 'pending', requestingClientLabel: 'Breeze Assist', actionArguments: { toolName: elevation.toolName } });
      expect(row).not.toHaveProperty('executionId');
    }
    expect(mocks.push).toHaveBeenCalledTimes(1);
    expect(mocks.push).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({ approvalId: 'approval-1' }));
  });

  it('does not publish an expired or absent/already-decided elevation', async () => {
    await fanOutAssistApprovals({ ...args(), expiresAt: new Date(0) });
    expect(mocks.select).not.toHaveBeenCalled();
    const values = prepare([]);
    await fanOutAssistApprovals(args());
    expect(values).not.toHaveBeenCalled();
    expect(mocks.push).not.toHaveBeenCalled();
  });

  it('does not duplicate approval rows or push when fanout retries', async () => {
    const values = prepare([elevation], [{ id: 'prior-approval' }]);
    await fanOutAssistApprovals(args());
    expect(values).not.toHaveBeenCalled();
    expect(mocks.push).not.toHaveBeenCalled();
  });

  it('does not create rows or notify anybody when no technician is eligible', async () => {
    const values = prepare([elevation]);
    mocks.audience.mockResolvedValue({ people: [] });
    await fanOutAssistApprovals(args());
    expect(values).not.toHaveBeenCalled();
    expect(mocks.push).not.toHaveBeenCalled();
  });
});
