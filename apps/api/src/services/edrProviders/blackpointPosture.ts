/**
 * Blackpoint's asset fields are observations, not a live Windows Defender check.
 * Only a small fixed set of booleans and canonical timestamps is model-visible.
 * Never return vendor_raw itself: it can carry arbitrary vendor-authored text.
 */

/** Same conservative evidence horizon used by the EDR endpoint freshness policy.
 * This is a local policy, not a vendor-defined heartbeat SLA. */
export const BLACKPOINT_POSTURE_FRESHNESS_MS = 24 * 60 * 60 * 1000;

export const BLACKPOINT_POSTURE_FIELDS = [
  'windowsDefenderEnabled', 'firewallEnabled', 'encrypted', 'osIsEol', 'osUpdatesEnabled',
] as const;
type PostureField = (typeof BLACKPOINT_POSTURE_FIELDS)[number];
type PostureFreshness = 'recent' | 'stale' | 'unknown';

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

/** Timestamps without an offset are ambiguous; invalid/future dates are not evidence. */
function asObservedAt(value: unknown, now: Date): string | null {
  if (typeof value !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    return null;
  }
  // Date.parse accepts some invalid calendar dates (e.g. Feb 30) by rolling
  // them into the next month. Do not treat that normalized date as evidence.
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1 || month > 12 || day < 1 || day > (daysInMonth[month - 1] ?? 0) ||
      Number(value.slice(11, 13)) > 23) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || !Number.isFinite(now.getTime()) || ms > now.getTime()) return null;
  return new Date(ms).toISOString();
}

export interface BlackpointEndpointPosture {
  provider: 'blackpoint';
  inventoryObservedAt: string | null;
  agentLastSeenOn: string | null;
  assetLastSeenOn: string | null;
  assetUpdatedOn: string | null;
  agentVersion: string | null;
  postureFreshness: PostureFreshness;
  posture: Record<PostureField, boolean | null>;
}

export function projectBlackpointPosture(
  row: { vendorRaw: unknown; agentVersion: string | null },
  now: Date,
): BlackpointEndpointPosture {
  const raw = record(row.vendorRaw);
  const inventoryObservedAt = asObservedAt(raw.inventoryObservedAt, now);
  const agentLastSeenOn = asObservedAt(raw.agentLastSeenOn, now);
  const assetLastSeenOn = asObservedAt(raw.assetLastSeenOn, now);
  const assetUpdatedOn = asObservedAt(raw.assetUpdatedOn, now);
  const times = [inventoryObservedAt, agentLastSeenOn, assetLastSeenOn, assetUpdatedOn];

  // Require both recent API collection and recent vendor observation evidence.
  // These source-level timestamps cannot tell when each boolean was measured.
  // A recent network scan alone cannot establish current endpoint protection.
  const stale = times.some((at) => at !== null && now.getTime() - Date.parse(at) > BLACKPOINT_POSTURE_FRESHNESS_MS);
  const postureFreshness: PostureFreshness = stale ? 'stale' : times.some((at) => at === null) ? 'unknown' : 'recent';
  const posture = {} as Record<PostureField, boolean | null>;
  for (const field of BLACKPOINT_POSTURE_FIELDS) {
    const value = raw[field];
    posture[field] = postureFreshness === 'recent' && typeof value === 'boolean' ? value : null;
  }

  // The tool's status output is not raw-text fenced. Permit only a numeric
  // dotted version (never a vendor free-text string) and null otherwise.
  const agentVersion = typeof row.agentVersion === 'string' &&
    /^\d{1,10}(?:\.\d{1,10}){1,5}$/.test(row.agentVersion) ? row.agentVersion : null;

  return {
    provider: 'blackpoint',
    inventoryObservedAt,
    agentLastSeenOn,
    assetLastSeenOn,
    assetUpdatedOn,
    agentVersion,
    postureFreshness,
    posture,
  };
}
