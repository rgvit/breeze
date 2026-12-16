import { afterEach, describe, expect, it, vi } from 'vitest';
import { DesktopSessionBroker, LEASE_GRACE_MS, LEASE_RENEW_MS, parseSignal, validateServerOrigin, type BrokerDeps } from './broker';

const DEVICE = '11111111-1111-1111-1111-111111111111';
const SESSION = '22222222-2222-2222-2222-222222222222';

function setup() {
  let generation = 1;
  let origin = 'https://breeze.example';
  const core = vi.fn(async (path: string) => {
    if (path === '/remote/sessions') return { id: SESSION, deviceId: DEVICE, type: 'desktop' };
    if (path.endsWith('desktop-connect-code')) return { code: 'secret-single-use' };
    if (path.endsWith('lease/renew')) return { status: 'renewed' };
    return {};
  });
  const request = vi.fn(async (url: string, _options: RequestInit) => url.endsWith('connect/exchange')
    ? Response.json({ accessToken: 'scoped-secret' })
    : Response.json({ ok: true }));
  const onTerminated = vi.fn();
  const deps: BrokerDeps = {
    coreRequest: core as unknown as BrokerDeps['coreRequest'],
    request,
    generation: () => generation,
    serverUrl: async () => origin,
    onTerminated,
  };
  return {
    broker: new DesktopSessionBroker(deps), core, request, onTerminated,
    changeGeneration: () => { generation++; },
    changeOrigin: () => { origin = 'https://other.example'; },
  };
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('viewer operation allowlist', () => {
  it('only allows HTTPS authority, not a credential-bearing URL or path', () => {
    expect(validateServerOrigin('https://breeze.example/')).toBe('https://breeze.example');
    for (const url of ['http://breeze.example', 'https://u:p@breeze.example', 'https://breeze.example/x', 'https://breeze.example/?key=bad']) {
      expect(() => validateServerOrigin(url)).toThrow();
    }
  });
  it('only allows fixed signaling operations and validated payloads', () => {
    expect(parseSignal('session', null)).toEqual({ operation: 'session' });
    expect(parseSignal('offer', JSON.stringify({ offer: 'v=0', displayIndex: 3 })).operation).toBe('offer');
    expect(parseSignal('ice', JSON.stringify({ candidate: { candidate: 'candidate:abc', sdpMid: '0' } })).operation).toBe('ice');
    for (const [op, body] of [
      ['../../auth', null], ['__proto__', null], ['end', null], ['session', '{}'],
      ['offer', JSON.stringify({ offer: 'v=0', displayIndex: -1 })],
      ['offer', JSON.stringify({ offer: 'v=0', url: 'https://other.example' })],
      ['ice', JSON.stringify({ candidate: { candidate: 'abc', Authorization: 'secret' } })],
      ['offer', 'x'.repeat(140000)],
    ]) expect(() => parseSignal(op, body)).toThrow();
  });
});

describe('session broker', () => {
  it('creates the selected desktop session and returns only a session ID', async () => {
    const s = setup();
    expect(await s.broker.start(DEVICE)).toEqual({ sessionId: SESSION });
    expect(s.core).toHaveBeenNthCalledWith(1, '/remote/sessions',
      { method: 'POST', body: JSON.stringify({ deviceId: DEVICE, type: 'desktop' }) });
    expect(s.request.mock.calls[0][0]).toContain('/desktop-ws/connect/exchange');
    expect(s.request.mock.calls[0][1].headers).not.toHaveProperty('Authorization');
    const result = await s.broker.signal('ice-servers');
    expect(result.status).toBe(200);
    expect(s.request.mock.calls[1][0]).toBe(`https://breeze.example/api/v1/desktop-ws/${SESSION}/viewer/ice-servers`);
    expect(s.request.mock.calls[1][1].headers).toMatchObject({ Authorization: 'Bearer scoped-secret' });
    s.broker.close();
    expect(s.request.mock.calls[2][0]).toContain('/viewer/end');
    await expect(s.broker.signal('session')).rejects.toThrow();
  });

  it('rejects a second start and an arbitrary operation', async () => {
    const s = setup();
    await s.broker.start(DEVICE);
    await expect(s.broker.start(DEVICE)).rejects.toThrow();
    await expect(s.broker.signal('end')).rejects.toThrow();
    expect(s.request).toHaveBeenCalledTimes(1);
    s.broker.close();
  });

  it('does not signal after native auth or server changes', async () => {
    const a = setup(); await a.broker.start(DEVICE);
    a.changeGeneration();
    await expect(a.broker.signal('offer', '{"offer":"v=0"}')).rejects.toThrow();
    expect(a.request.mock.calls.map(call => call[0])).not.toContain(`https://breeze.example/api/v1/desktop-ws/${SESSION}/viewer/offer`);
    expect(a.onTerminated).toHaveBeenCalled();
    a.broker.close();
    const b = setup(); await b.broker.start(DEVICE);
    b.changeOrigin();
    await expect(b.broker.signal('session')).rejects.toThrow();
    expect(b.request.mock.calls.every(call => call[0].startsWith('https://breeze.example/'))).toBe(true);
    expect(b.onTerminated).toHaveBeenCalled();
    b.broker.close();
  });

  it('closes a session created after the user cancels', async () => {
    const s = setup();
    let complete!: (r: { id: string; deviceId: string; type: string }) => void;
    s.core.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const pending = s.broker.start(DEVICE);
    await Promise.resolve();
    s.broker.close();
    complete({ id: SESSION, deviceId: DEVICE, type: 'desktop' });
    await expect(pending).rejects.toThrow();
    expect(s.core).toHaveBeenCalledWith(`/remote/sessions/${SESSION}/end`, { method: 'POST' }, 2_000);
    expect(s.request).not.toHaveBeenCalled();
  });

  it('cleans up authorization when the scoped E2E exchange is denied', async () => {
    const s = setup();
    s.request.mockResolvedValueOnce(new Response(null, { status: 403 }));
    await expect(s.broker.start(DEVICE)).rejects.toThrow('HTTP 403');
    expect(s.core).toHaveBeenCalledWith(`/remote/sessions/${SESSION}/end`, { method: 'POST' }, 2_000);
  });

  it('ends immediately on lease authorization denial', async () => {
    vi.useFakeTimers();
    const s = setup();
    await s.broker.start(DEVICE);
    s.core.mockRejectedValueOnce(Object.assign(new Error('denied'), { statusCode: 403 }));
    await vi.advanceTimersByTimeAsync(LEASE_RENEW_MS);
    expect(s.onTerminated).toHaveBeenCalledWith('Session ended: access revoked.');
    expect(s.request.mock.calls.at(-1)?.[0]).toContain('/viewer/end');
  });

  it('does not extend lease grace during transient errors', async () => {
    vi.useFakeTimers();
    const s = setup();
    await s.broker.start(DEVICE);
    s.core.mockRejectedValue(Object.assign(new Error('unavailable'), { statusCode: 503 }));
    await vi.advanceTimersByTimeAsync(LEASE_GRACE_MS - 1);
    expect(s.onTerminated).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(s.onTerminated).toHaveBeenCalledWith('Session ended: connection lost.');
  });

  it('renews the lease without exposing a bearer to the viewer', async () => {
    vi.useFakeTimers();
    const s = setup();
    await s.broker.start(DEVICE);
    await vi.advanceTimersByTimeAsync(LEASE_RENEW_MS * 4);
    expect(s.onTerminated).not.toHaveBeenCalled();
    expect(s.core).toHaveBeenCalledWith(`/remote/sessions/${SESSION}/lease/renew`,
      expect.objectContaining({ method: 'POST' }), 10_000);
    s.broker.close();
  });
});
