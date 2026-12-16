export interface Monitor {
  index: number;
  name: string;
  width: number;
  height: number;
  isPrimary: boolean;
}

export const ACK_TIMEOUT_MS = 8_000;
export const FRAME_SETTLE_MS = 300;

function nonnegativeInteger(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

export function parseMonitors(value: unknown): Monitor[] {
  if (!Array.isArray(value)) return [];
  const result = new Map<number, Monitor>();
  for (const raw of value.slice(0, 64)) {
    if (!raw || typeof raw !== 'object') continue;
    const m = raw as Record<string, unknown>;
    if (!nonnegativeInteger(m.index) || !nonnegativeInteger(m.width) || !m.width ||
        !nonnegativeInteger(m.height) || !m.height || result.has(m.index)) continue;
    result.set(m.index, {
      index: m.index,
      width: m.width,
      height: m.height,
      name: typeof m.name === 'string' && m.name.trim() ? m.name.slice(0, 100) : `Display ${m.index + 1}`,
      isPrimary: m.isPrimary === true,
    });
  }
  return Array.from(result.values());
}

/**
 * Monitor IDs are actual agent indexes, not array positions. Input is held
 * from the explicit switch request through the ACK and a newly decoded frame.
 * A timeout is terminal; we don't guess which screen now receives clicks.
 */
export class MonitorSelection {
  monitors: Monitor[] = [];
  active: number | null = 0; // The mobile offer explicitly requests display 0.
  pending: number | null = null;
  private deadline = 0;
  private ackAt: number | null = null;
  private freshFrameAt: number | null = null;
  private expectedSize: { width: number; height: number } | null = null;

  replace(value: unknown): void {
    this.monitors = parseMonitors(value);
    if (this.active !== null && !this.monitors.some(m => m.index === this.active)) {
      this.active = null;
    }
  }

  request(index: number, now: number): boolean {
    if (this.pending !== null || index === this.active || !this.monitors.some(m => m.index === index)) return false;
    this.pending = index;
    this.deadline = now + ACK_TIMEOUT_MS;
    this.ackAt = null;
    this.freshFrameAt = null;
    this.expectedSize = null;
    return true;
  }

  acknowledge(index: unknown, now: number, resolution?: { width: unknown; height: unknown }): boolean {
    if (!nonnegativeInteger(index) || !this.monitors.some(m => m.index === index)) return false;
    if (this.pending !== null && this.pending !== index) return false;
    this.active = index;
    // Agent-side resolution/display changes also invalidate old coordinates.
    this.pending = index;
    this.ackAt = now;
    this.deadline = now + ACK_TIMEOUT_MS;
    this.freshFrameAt = null;
    this.expectedSize = resolution && nonnegativeInteger(resolution.width) && resolution.width &&
      nonnegativeInteger(resolution.height) && resolution.height
      ? { width: resolution.width, height: resolution.height } : null;
    return true;
  }

  onFrame(now: number, width?: number, height?: number): void {
    if (this.expectedSize && (width !== this.expectedSize.width || height !== this.expectedSize.height)) return;
    if (this.ackAt !== null && now >= this.ackAt + FRAME_SETTLE_MS) this.freshFrameAt = now;
  }

  update(now: number): 'ready' | 'holding' | 'timeout' {
    if (this.pending === null) return this.active === null ? 'holding' : 'ready';
    if (now >= this.deadline) return 'timeout';
    if (this.freshFrameAt !== null) {
      this.pending = null;
      this.ackAt = null;
      return 'ready';
    }
    return 'holding';
  }
}
