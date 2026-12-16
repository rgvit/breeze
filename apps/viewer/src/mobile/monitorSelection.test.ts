import { describe, expect, it } from 'vitest';
import { ACK_TIMEOUT_MS, FRAME_SETTLE_MS, MonitorSelection, parseMonitors } from './monitorSelection';
const primary = { index: 0, name: 'Primary', width: 1920, height: 1080, isPrimary: true };
const extra = { index: 4, name: 'Second', width: 2560, height: 1440, isPrimary: false };

describe('mobile monitor selection', () => {
  it('validates monitor IDs and keeps sparse agent indexes', () => {
    expect(parseMonitors([extra, primary, extra, { ...primary, index: -1 }, { ...primary, index: 2, width: 0 }])).toEqual([extra, primary]);
    expect(parseMonitors(null)).toEqual([]);
  });
  it('holds input until the requested monitor ACK and a later decoded frame', () => {
    const state = new MonitorSelection(); state.replace([primary, extra]);
    expect(state.request(1, 0)).toBe(false);
    expect(state.request(4, 100)).toBe(true);
    expect(state.request(0, 101)).toBe(false);
    expect(state.active).toBe(0);
    expect(state.update(101)).toBe('holding');
    expect(state.acknowledge(0, 200)).toBe(false);
    expect(state.acknowledge(4, 300)).toBe(true);
    expect(state.active).toBe(4);
    state.onFrame(300 + FRAME_SETTLE_MS - 1);
    expect(state.update(300 + FRAME_SETTLE_MS - 1)).toBe('holding');
    state.onFrame(300 + FRAME_SETTLE_MS);
    expect(state.update(300 + FRAME_SETTLE_MS)).toBe('ready');
    expect(state.pending).toBeNull();
  });
  it('fails closed if no ACK or no new frame arrives', () => {
    const state = new MonitorSelection(); state.replace([primary, extra]);
    state.request(4, 0);
    expect(state.update(ACK_TIMEOUT_MS)).toBe('timeout');
    const second = new MonitorSelection(); second.replace([primary, extra]);
    second.request(4, 0); second.acknowledge(4, 100);
    expect(second.update(100 + ACK_TIMEOUT_MS)).toBe('timeout');
  });
  it('holds across a resolution change until actual decoded size matches', () => {
    const state = new MonitorSelection(); state.replace([primary, extra]);
    state.acknowledge(0, 0, { width: 1280, height: 720 });
    state.onFrame(FRAME_SETTLE_MS + 100, 1920, 1080);
    expect(state.update(FRAME_SETTLE_MS + 100)).toBe('holding');
    state.onFrame(FRAME_SETTLE_MS + 200, 1280, 720);
    expect(state.update(FRAME_SETTLE_MS + 200)).toBe('ready');
  });
  it('does not recover from a late frame beyond the switch deadline', () => {
    const state = new MonitorSelection(); state.replace([primary, extra]);
    state.request(4, 0); state.acknowledge(4, 100);
    state.onFrame(100 + ACK_TIMEOUT_MS + 1);
    expect(state.update(100 + ACK_TIMEOUT_MS + 1)).toBe('timeout');
  });
  it('keeps the viewer held when the active display disappeared', () => {
    const state = new MonitorSelection(); state.replace([extra]);
    expect(state.active).toBeNull();
    expect(state.update(0)).toBe('holding');
    expect(state.request(4, 0)).toBe(true);
  });
});
