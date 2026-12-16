/**
 * Native-side owner of one desktop session. The embedded viewer can signal
 * WebRTC for this session only; it never receives either bearer or an API URL.
 * Keep this module dependency-injected so lifecycle/race tests need no device.
 */
export const LEASE_RENEW_MS = 25_000;
export const LEASE_GRACE_MS = 90_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_SIGNAL_BODY = 128 * 1024;
const MAX_SIGNAL_RESPONSE = 2 * 1024 * 1024;
class AuthorityChangedError extends Error {}
const OPERATIONS = {
  'ice-servers': 'GET',
  session: 'GET',
  offer: 'POST',
  ice: 'POST',
} as const;

export type SignalOperation = keyof typeof OPERATIONS;
export interface SignalReply {
  status: number;
  body: string;
  retryAfter: string | null;
}

export interface BrokerDeps {
  coreRequest<T>(path: string, options?: RequestInit, timeoutMs?: number): Promise<T>;
  serverUrl(): Promise<string>;
  generation(): number;
  request(url: string, options: RequestInit, timeoutMs: number): Promise<Response>;
  onTerminated(reason: string): void;
}

export function validateServerOrigin(raw: string): string {
  const url = new URL(raw);
  // The existing mobile app supports non-HTTPS dev servers; remote control
  // intentionally doesn't. No tokens to URL credentials or arbitrary paths.
  if (url.protocol !== 'https:' || url.username || url.password ||
      url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) {
    throw new Error('Remote desktop requires a configured HTTPS server origin.');
  }
  return url.origin;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function integer(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function parseSignal(operation: unknown, raw: unknown): {
  operation: SignalOperation; body?: string;
} {
  if (typeof operation !== 'string' ||
      !Object.prototype.hasOwnProperty.call(OPERATIONS, operation)) {
    throw new Error('Unsupported viewer operation.');
  }
  const op = operation as SignalOperation;
  if (OPERATIONS[op] === 'GET') {
    if (raw !== undefined && raw !== null && raw !== '') throw new Error('GET does not accept a body.');
    return { operation: op };
  }
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_SIGNAL_BODY) {
    throw new Error('Invalid viewer signal body.');
  }
  const data: unknown = JSON.parse(raw);
  if (!isRecord(data)) throw new Error('Invalid viewer signal.');
  if (op === 'offer') {
    if (typeof data.offer !== 'string' || !data.offer.startsWith('v=0') ||
        Object.keys(data).some(k => !['offer', 'displayIndex', 'targetSessionId'].includes(k)) ||
        ('displayIndex' in data && !integer(data.displayIndex)) ||
        ('targetSessionId' in data && !integer(data.targetSessionId))) {
      throw new Error('Invalid WebRTC offer.');
    }
  } else {
    const c = data.candidate;
    if (Object.keys(data).length !== 1 || !isRecord(c) || typeof c.candidate !== 'string' ||
        c.candidate.length === 0 || c.candidate.length > 4096 ||
        Object.keys(c).some(k => !['candidate', 'sdpMid', 'sdpMLineIndex', 'usernameFragment'].includes(k)) ||
        ('sdpMid' in c && c.sdpMid !== null && (typeof c.sdpMid !== 'string' || c.sdpMid.length > 256)) ||
        ('sdpMLineIndex' in c && c.sdpMLineIndex !== null && !integer(c.sdpMLineIndex)) ||
        ('usernameFragment' in c && c.usernameFragment !== null &&
          (typeof c.usernameFragment !== 'string' || c.usernameFragment.length > 256))) {
      throw new Error('Invalid ICE candidate.');
    }
  }
  return { operation: op, body: JSON.stringify(data) };
}

export class DesktopSessionBroker {
  private readonly generation: number;
  private origin: string | null = null;
  private id: string | null = null;
  private token: string | null = null;
  private started = false;
  private stopped = false;
  private cleanupPromise: Promise<void> | null = null;
  private leaseTimer: ReturnType<typeof setTimeout> | null = null;
  private expiryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly abort = new AbortController();

  constructor(private readonly deps: BrokerDeps) {
    this.generation = deps.generation();
  }

  private assertActive(): void {
    if (this.stopped || this.generation !== this.deps.generation()) {
      throw new AuthorityChangedError('Remote session is no longer active.');
    }
  }

  private async assertServer(): Promise<void> {
    this.assertActive();
    if (validateServerOrigin(await this.deps.serverUrl()) !== this.origin) {
      throw new AuthorityChangedError('The selected server changed. Reconnect to continue.');
    }
    this.assertActive();
  }

  async start(deviceId: string): Promise<{ sessionId: string }> {
    if (this.started || this.stopped || !UUID.test(deviceId)) throw new Error('Invalid remote session start.');
    this.started = true;
    try {
      this.origin = validateServerOrigin(await this.deps.serverUrl());
      this.assertActive();
      const created = await this.deps.coreRequest<{ id: string; deviceId: string; type: string }>(
        '/remote/sessions', { method: 'POST', body: JSON.stringify({ deviceId, type: 'desktop' }) },
      );
      if (!UUID.test(created.id)) throw new Error('Invalid session creation response.');
      if (created.deviceId !== deviceId || created.type !== 'desktop') {
        throw new Error('Session creation response did not match the selected device.');
      }
      this.id = created.id;
      await this.assertServer();
      const { code } = await this.deps.coreRequest<{ code: string }>(
        `/remote/sessions/${this.id}/desktop-connect-code`, { method: 'POST' },
      );
      await this.assertServer();
      if (typeof code !== 'string' || !code || code.length > 512) throw new Error('Invalid desktop connect code.');
      // One-time exchange only: no retries or logged-in operator bearer.
      const exchange = await this.deps.request(
        `${this.origin}/api/v1/desktop-ws/connect/exchange`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId: this.id, code }), redirect: 'error',
          cache: 'no-store', credentials: 'omit' },
        15_000,
      );
      if (!exchange.ok) throw new Error(`Desktop authorization failed (HTTP ${exchange.status}).`);
      const data = await exchange.json() as { accessToken?: unknown };
      if (typeof data.accessToken !== 'string' || !data.accessToken || data.accessToken.length > 16384) {
        throw new Error('Invalid viewer authorization response.');
      }
      this.token = data.accessToken;
      await this.assertServer();
      this.armExpiry();
      this.scheduleLease();
      return { sessionId: this.id };
    } catch (error) {
      // If a cancellation happened while server-side creation/exchange was
      // in flight, close() may not have known the ID/token yet. Clean up now.
      this.stop();
      await this.cleanup();
      throw error;
    }
  }

  async signal(operation: unknown, raw?: unknown): Promise<SignalReply> {
    const signal = parseSignal(operation, raw);
    try { await this.assertServer(); }
    catch (error) {
      if (error instanceof AuthorityChangedError && !this.stopped) this.terminate('Session ended: authentication or server changed.');
      throw error;
    }
    if (!this.id || !this.origin || !this.token) throw new Error('Remote session has not been authorized.');
    const resp = await this.deps.request(
      `${this.origin}/api/v1/desktop-ws/${this.id}/viewer/${signal.operation}`,
      { method: OPERATIONS[signal.operation],
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.token}` },
        body: signal.body, signal: this.abort.signal, redirect: 'error', credentials: 'omit', cache: 'no-store' },
      20_000,
    );
    const body = await resp.text();
    this.assertActive();
    if (body.length > MAX_SIGNAL_RESPONSE) throw new Error('Viewer signal response is too large.');
    return { status: resp.status, body, retryAfter: resp.headers.get('Retry-After') };
  }

  private armExpiry(): void {
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    this.expiryTimer = setTimeout(() => this.terminate('Session ended: connection lost.'), LEASE_GRACE_MS);
  }

  private scheduleLease(): void {
    if (!this.stopped) this.leaseTimer = setTimeout(() => void this.renewLease(), LEASE_RENEW_MS);
  }

  private async renewLease(): Promise<void> {
    if (this.stopped) return;
    try {
      await this.assertServer();
      const reply = await this.deps.coreRequest<{ status: string }>(
        `/remote/sessions/${this.id}/lease/renew`, { method: 'POST', signal: this.abort.signal }, 10_000,
      );
      this.assertActive();
      if (reply.status !== 'renewed') {
        this.terminate('Session ended: access could not be verified.');
        return;
      }
      this.armExpiry();
    } catch (error) {
      if (this.stopped) return;
      const status = (error as { statusCode?: number } | null)?.statusCode;
      if (error instanceof AuthorityChangedError || this.generation !== this.deps.generation() ||
          (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429)) {
        this.terminate('Session ended: access revoked.');
        return;
      }
      // A temporary service/network failure cannot extend the grace period.
    }
    this.scheduleLease();
  }

  private terminate(reason: string): void {
    if (this.stopped) return;
    this.close();
    this.deps.onTerminated(reason);
  }

  private stop(): void {
    this.stopped = true;
    this.abort.abort();
    if (this.leaseTimer) clearTimeout(this.leaseTimer);
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
  }

  // Best effort, bounded. Never send a normal user request if the native
  // login or selected server has changed. The viewer token is scoped to this
  // session and still works after an app logout when the server allows ending.
  private cleanup(): Promise<void> {
    if (this.cleanupPromise) return this.cleanupPromise;
    if (!this.id || !this.origin) return Promise.resolve();
    const id = this.id;
    const origin = this.origin;
    const token = this.token;
    this.token = null;
    this.cleanupPromise = (async () => {
      if (token) {
        try {
          const result = await this.deps.request(`${origin}/api/v1/desktop-ws/${id}/viewer/end`, {
            method: 'POST', headers: { Authorization: `Bearer ${token}` },
            redirect: 'error', credentials: 'omit', cache: 'no-store',
          }, 2_000);
          if (result.ok || result.status === 400) return;
        } catch { /* fall through to a still-authorized native session */ }
      }
      try {
        if (this.generation === this.deps.generation() &&
            validateServerOrigin(await this.deps.serverUrl()) === origin &&
            this.generation === this.deps.generation()) {
          await this.deps.coreRequest(`/remote/sessions/${id}/end`, { method: 'POST' }, 2_000);
        }
      } catch { /* the agent/server lease will expire even when unreachable */ }
    })();
    return this.cleanupPromise;
  }

  close(): void {
    this.stop();
    // While the one-time exchange is pending, let its result own cleanup;
    // start() will see stopped and close the newly minted scoped token.
    if (this.token) void this.cleanup();
  }
}
