import { createWebRTCSession, isWebRTCSupported, scaleVideoCoords, type WebRTCSession } from '../lib/webrtc';
import type { apiFetch } from '../lib/api';
import { openReliableInputChannel } from '../lib/transports/webrtc';
import { InputSequencer } from '../lib/inputSequencer';
import { ReliableInputRouter } from '../lib/reliableInput';
import { createInputCapabilitiesGate } from '../lib/inputCapabilities';
import { sendPasteText, pasteFailureMessage } from '../lib/pasteText';
import { ClipboardSync } from '../lib/clipboardSync';
import { parseSessionEndingMessage, sessionEndingText } from '../lib/sessionEnd';
import { MonitorSelection } from './monitorSelection';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const video = $<HTMLVideoElement>('video');
const viewport = $('viewport');
const monitorSelect = $<HTMLSelectElement>('monitors');
const text = $<HTMLTextAreaElement>('text');
const clipText = $<HTMLTextAreaElement>('clip-text');
const mode = $<HTMLSelectElement>('mode');
const control = $<HTMLButtonElement>('control');
const caps = createInputCapabilitiesGate();
const monitors = new MonitorSelection();
const seq = new InputSequencer();

let port: MessagePort | null = null;
let session: WebRTCSession | null = null;
let sessionId: string | null = null;
let stopped = false;
let viewOnly = true;
let zoom = 1;
let clipboard: ClipboardSync | null = null;
let dragging = false;
let pointer: { id: number; x: number; y: number; panX: number; panY: number } | null = null;
let lastPoint: { x: number; y: number } | null = null;
let isPasting = false;
let switchInterval: ReturnType<typeof setInterval> | undefined;
let frameHandle: number | undefined;
let firstMonitorList = false;
let earlyAck: Record<string, unknown> | null = null;
let discoveryTimer: ReturnType<typeof setTimeout> | undefined;
let idCounter = 0;
let startupTimer: ReturnType<typeof setTimeout> | undefined;
let peerDropTimer: ReturnType<typeof setTimeout> | undefined;
const pending = new Map<number, {
  resolve: (response: Response) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}>();

function status(message: string) {
  $('status').textContent = message;
}

function post(message: Record<string, unknown>) {
  if (!port) throw new Error('Native viewer bridge is unavailable.');
  port.postMessage(JSON.stringify(message));
}

// No network fetch in the WebView. The broker owns the actual origin and
// token, verifies the operation and caller generation, and strips headers.
const brokerFetch: typeof apiFetch = async (_origin, path, _token, options = {}) => {
  if (stopped || !sessionId) throw new Error('Remote session ended.');
  const prefix = `/api/v1/desktop-ws/${sessionId}/viewer/`;
  if (!path.startsWith(prefix)) throw new Error('Invalid signaling operation.');
  const operation = path.slice(prefix.length);
  if (!['ice-servers', 'offer', 'session', 'ice'].includes(operation)) throw new Error('Unsupported signaling operation.');
  const expectedMethod = ['offer', 'ice'].includes(operation) ? 'POST' : 'GET';
  if ((options.method ?? 'GET') !== expectedMethod || (options.body != null && typeof options.body !== 'string')) {
    throw new Error('Invalid signaling method or body.');
  }
  const requestId = ++idCounter;
  return new Promise<Response>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(requestId);
      reject(new Error('Signaling timed out.'));
    }, 25_000);
    pending.set(requestId, { resolve, reject, timer });
    try { post({ type: 'signal', id: requestId, operation, body: options.body ?? null }); }
    catch { clearTimeout(timer); pending.delete(requestId); reject(new Error('Native signaling bridge is unavailable.')); }
  });
};

const router = new ReliableInputRouter(seq, {
  lossyChannel: () => session?.inputChannel ?? null,
  openReliableChannel: () => session ? openReliableInputChannel(session.pc) : null,
  reconcileHeld: () => { dragging = false; pointer = null; },
  onNotice: status,
});

function inputReady() {
  return !stopped && !viewOnly && !!session && session.pc.connectionState === 'connected' &&
    session.inputChannel.readyState === 'open' && firstMonitorList &&
    monitors.active !== null && monitors.update(performance.now()) === 'ready' &&
    video.videoWidth > 0 && video.videoHeight > 0;
}

function sendInput(event: Record<string, unknown>) {
  try { return inputReady() && router.send(event) === 'sent'; } catch { return false; }
}

function pauseControl() {
  releaseHeld();
  viewOnly = true;
  control.textContent = 'Enable control';
  control.setAttribute('aria-pressed', 'false');
}

function releaseHeld() {
  try {
    if (dragging && lastPoint) router.send({ type: 'mouse_up', button: 'left', ...lastPoint });
  } catch { /* channel already closed */ }
  try { router.resetHeld(); } catch { /* channel already closed */ }
  dragging = false;
  pointer = null;
}

function controlMessage(message: Record<string, unknown>) {
  if (session?.controlChannel.readyState !== 'open') throw new Error('Remote control channel not ready.');
  session.controlChannel.send(JSON.stringify(message));
}

function refreshDisplays() {
  try { controlMessage({ type: 'list_monitors' }); }
  catch { status('Display discovery is not ready.'); }
}

function renderMonitors() {
  monitorSelect.replaceChildren();
  if (!monitors.monitors.length) {
    const option = new Option(firstMonitorList ? 'No displays reported' : 'Discovering displays…', '');
    monitorSelect.add(option);
  } else {
    if (monitors.active === null && monitors.pending === null) monitorSelect.add(new Option('Select a display', ''));
    for (const monitor of monitors.monitors) {
      const label = `${monitor.name}${monitor.isPrimary ? ' (Primary)' : ''} · ${monitor.width}×${monitor.height}`;
      monitorSelect.add(new Option(label, String(monitor.index)));
    }
    monitorSelect.value = String(monitors.pending ?? monitors.active ?? '');
  }
  monitorSelect.disabled = stopped || monitors.pending !== null || !monitors.monitors.length;
}

function switchTo(index: number) {
  if (!monitors.request(index, performance.now())) { renderMonitors(); return; }
  pauseControl();
  lastPoint = null;
  renderMonitors();
  status('Switching display…');
  try { controlMessage({ type: 'switch_monitor', value: index }); }
  catch { finish('Could not switch display safely. Please reconnect.'); }
}

function monitorFrame() {
  if (stopped) return;
  monitors.onFrame(performance.now(), video.videoWidth, video.videoHeight);
  if (monitors.pending !== null && monitors.update(performance.now()) === 'ready') {
    renderMonitors();
    status('Display ready · enable control to continue.');
  } else if (monitors.pending === null && monitorSelect.disabled && monitors.monitors.length) {
    renderMonitors();
    status('Display ready · enable control to continue.');
  }
  if (typeof video.requestVideoFrameCallback === 'function') frameHandle = video.requestVideoFrameCallback(monitorFrame);
}

function updateConnected() {
  if (!session || stopped) return;
  const connected = session.pc.connectionState === 'connected';
  if (connected) {
    clearTimeout(peerDropTimer);
    clearTimeout(startupTimer);
    if (!firstMonitorList && discoveryTimer === undefined) {
      discoveryTimer = setTimeout(() => {
        if (!firstMonitorList || !monitors.monitors.length || !video.videoWidth) finish('No usable remote displays or video were reported. Reconnect to continue.');
      }, 20_000);
    }
    if (monitors.pending === null) status('Connected · WebRTC');
    $('toolbar').hidden = false;
    $('tools').hidden = false;
  } else if (session.pc.connectionState === 'disconnected') {
    pauseControl();
    status('Connection interrupted…');
    clearTimeout(peerDropTimer);
    peerDropTimer = setTimeout(() => finish('Connection lost. Reconnect to continue.'), 10_000);
  } else if (['closed', 'failed'].includes(session.pc.connectionState)) {
    finish('Remote desktop connection ended. Reconnect to continue.');
  }
}

function receiveControl(event: MessageEvent) {
  if (stopped || typeof event.data !== 'string' || event.data.length > 128 * 1024) return;
  try {
    const m = JSON.parse(event.data) as Record<string, unknown>;
    if (m.type === 'monitors') {
      firstMonitorList = true;
      monitors.replace(m.monitors);
      if (earlyAck) {
        const ack = earlyAck;
        earlyAck = null;
        if (!monitors.acknowledge(ack.index, performance.now(), ack.reason === 'resolution_change'
          ? { width: ack.width, height: ack.height } : undefined)) {
          finish('Display changed unexpectedly. Reconnect to continue.'); return;
        }
        controlMessage({ type: 'request_keyframe' });
      }
      renderMonitors();
      if (monitors.active === null && monitors.monitors.length && monitors.pending === null) {
        switchTo((monitors.monitors.find(x => x.isPrimary) ?? monitors.monitors[0]).index);
      }
    } else if (m.type === 'monitor_switched') {
      pauseControl();
      router.onControlMessage(m);
      lastPoint = null;
      if (!firstMonitorList) { earlyAck = m; refreshDisplays(); return; }
      if (monitors.acknowledge(m.index, performance.now(),
        m.reason === 'resolution_change' ? { width: m.width, height: m.height } : undefined)) {
        renderMonitors();
        status('Waiting for the new display…');
        controlMessage({ type: 'request_keyframe' });
      } else if (monitors.pending === null) {
        // Unexpected index: never send input against unknown coordinates.
        finish('Display changed unexpectedly. Reconnect to continue.');
      }
    } else if (m.type === 'input_capabilities') {
      caps.apply(m);
      router.onCapabilities(caps.snapshot());
    } else if (m.type === 'input_epoch') {
      lastPoint = null;
      router.onControlMessage(m);
    } else if (m.type === 'type_text_result' && m.ok === false) {
      status(pasteFailureMessage(m));
    } else if (m.type === 'session_ending') {
      const notice = parseSessionEndingMessage(m);
      finish(notice ? sessionEndingText(notice) : 'Remote session ended.');
    }
  } catch { /* malformed agent messages are not executable and cannot bypass gates */ }
}

function assignClipboard(channel: RTCDataChannel) {
  clipboard?.close();
  clipboard = new ClipboardSync({
    channel,
    // Manual text transfer only. Do not poll/read the Android OS clipboard,
    // and never silently put a client's clipboard contents into it.
    io: {
      readText: async () => clipText.value || null,
      readImagePng: async () => null,
      writeText: async (value) => { clipText.value = value; },
      writeImage: async () => { throw new Error('This viewer supports text clipboard only.'); },
    },
    hasFocus: () => false,
    lastInputAt: () => null,
    lastCopyIntentAt: () => null,
    onChange: (state) => {
      $<HTMLButtonElement>('receive-clip').disabled = !state.remoteItemAvailable;
      $<HTMLButtonElement>('send-clip').disabled = state.status?.viewerToHost === false;
    },
  });
}

async function start(id: string) {
  if (sessionId || stopped) return;
  if (!/^[0-9a-f-]{36}$/i.test(id)) return finish('Invalid remote session.');
  sessionId = id;
  if (!window.isSecureContext || !isWebRTCSupported()) {
    return finish('WebRTC is unavailable on this Android WebView. Update Android System WebView and try again.');
  }
  status('Connecting · WebRTC');
  startupTimer = setTimeout(() => finish('Remote desktop did not connect in time.'), 120_000);
  try {
    const candidate = await createWebRTCSession({
      sessionId: id, apiUrl: '', accessToken: '', fetcher: brokerFetch, strictIcePlan: true,
    }, video, 0, undefined, {
      onAwaitingUserApproval: () => status('Waiting for the remote user to approve…'),
    });
    if (stopped) { candidate.close(); return; }
    session = candidate;
    session.pc.addEventListener('connectionstatechange', updateConnected);
    session.pc.addEventListener('datachannel', event => {
      if (!stopped && event.channel.label === 'clipboard') assignClipboard(event.channel);
    });
    const ch = session.controlChannel;
    const opened = () => {
      if (stopped) return;
      caps.arm();
      controlMessage({ type: 'input_capabilities' });
      refreshDisplays();
      controlMessage({ type: 'request_keyframe' });
    };
    ch.addEventListener('message', receiveControl);
    ch.addEventListener('open', opened);
    ch.addEventListener('close', () => finish('Remote control channel closed.'));
    if (ch.readyState === 'open') opened();
    if (typeof video.requestVideoFrameCallback === 'function') frameHandle = video.requestVideoFrameCallback(monitorFrame);
    else video.addEventListener('timeupdate', monitorFrame);
    switchInterval = setInterval(() => {
      if (monitors.update(performance.now()) === 'timeout') finish('Display switch timed out. Reconnect to continue.');
    }, 100);
    updateConnected();
  } catch (error) {
    finish(error instanceof Error ? error.message : 'Could not connect to remote desktop.');
  }
}

function finish(reason = 'Remote session ended.') {
  if (stopped) return;
  stopped = true;
  releaseHeld();
  clearTimeout(startupTimer);
  clearTimeout(discoveryTimer);
  clearTimeout(peerDropTimer);
  clearInterval(switchInterval);
  if (frameHandle !== undefined) video.cancelVideoFrameCallback(frameHandle);
  caps.release();
  clipboard?.close();
  clipboard = null;
  router.detach();
  // Mark stopped before closing peer; close events cannot re-enter.
  session?.close();
  session = null;
  video.srcObject = null;
  for (const p of pending.values()) { clearTimeout(p.timer); p.reject(new Error(reason)); }
  pending.clear();
  text.value = '';
  clipText.value = '';
  status(reason);
  try { post({ type: 'ended', reason: reason.slice(0, 500) }); } catch { /* native owns session teardown */ }
  try { port?.close(); } catch { /* closed */ }
  port = null;
}

window.addEventListener('message', event => {
  // Android transfers one origin-scoped port after the local app page loads.
  if (port || stopped || event.data !== 'breeze-viewer' || event.ports.length !== 1) return;
  port = event.ports[0];
  port.onmessage = msg => {
    if (stopped || typeof msg.data !== 'string') return;
    try {
      const data = JSON.parse(msg.data);
      if (data.type === 'start' && typeof data.sessionId === 'string') {
        void start(data.sessionId);
      } else if (data.type === 'stop') {
        finish();
      } else if (data.type === 'pauseInput') {
        pauseControl();
      } else if (data.type === 'reply' && Number.isSafeInteger(data.id)) {
        const p = pending.get(data.id);
        if (!p) return;
        pending.delete(data.id); clearTimeout(p.timer);
        if (typeof data.error === 'string') { p.reject(new Error(data.error)); return; }
        if (!Number.isInteger(data.status) || data.status < 200 || data.status > 599 || typeof data.body !== 'string') {
          p.reject(new Error('Invalid signaling response.')); return;
        }
        p.resolve(new Response([204, 205, 304].includes(data.status) ? null : data.body, {
          status: data.status,
          headers: typeof data.retryAfter === 'string' ? { 'Retry-After': data.retryAfter } : {},
        }));
      }
    } catch { /* ignore malformed messages */ }
  };
  port.start();
  post({ type: 'ready' });
}, { once: false });

function pointAt(e: PointerEvent): { x: number; y: number } | null {
  if (!video.videoWidth || !video.videoHeight) return null;
  const r = video.getBoundingClientRect();
  if (!r.width || !r.height) return null;
  const scale = Math.min(r.width / video.videoWidth, r.height / video.videoHeight);
  const w = video.videoWidth * scale, h = video.videoHeight * scale;
  const x = e.clientX - r.left - (r.width - w) / 2;
  const y = e.clientY - r.top - (r.height - h) / 2;
  if (x < 0 || y < 0 || x >= w || y >= h) return null;
  return scaleVideoCoords(e.clientX, e.clientY, video);
}

video.addEventListener('pointerdown', e => {
  if (pointer || !e.isPrimary || (mode.value !== 'pan' && !inputReady())) return;
  e.preventDefault();
  const p = pointAt(e);
  if (!p && mode.value !== 'pan') return;
  try { video.setPointerCapture(e.pointerId); } catch { return; }
  pointer = { id: e.pointerId, x: e.clientX, y: e.clientY, panX: viewport.scrollLeft, panY: viewport.scrollTop };
  if (mode.value === 'drag' && p) {
    lastPoint = p;
    dragging = sendInput({ type: 'mouse_down', button: 'left', ...p });
  }
});
video.addEventListener('pointermove', e => {
  if (pointer?.id !== e.pointerId) return;
  e.preventDefault();
  if (mode.value === 'pan') {
    viewport.scrollLeft = pointer.panX + pointer.x - e.clientX;
    viewport.scrollTop = pointer.panY + pointer.y - e.clientY;
  } else if (dragging) {
    const p = pointAt(e);
    if (p && (session?.inputChannel.bufferedAmount ?? 0) < 128 * 1024) {
      lastPoint = p;
      sendInput({ type: 'mouse_move', ...p });
    }
  }
});
video.addEventListener('pointerup', e => {
  if (pointer?.id !== e.pointerId) return;
  const p = pointAt(e);
  const tap = Math.hypot(pointer.x - e.clientX, pointer.y - e.clientY) < 15;
  if (dragging) releaseHeld();
  else if (p && tap && ['tap', 'right'].includes(mode.value)) {
    const button = mode.value === 'right' ? 'right' : 'left';
    lastPoint = p;
    if (sendInput({ type: 'mouse_down', button, ...p })) {
      if (!sendInput({ type: 'mouse_up', button, ...p })) router.resetHeld();
    }
  }
  pointer = null;
});
video.addEventListener('pointercancel', releaseHeld);
video.addEventListener('lostpointercapture', releaseHeld);
video.addEventListener('contextmenu', e => e.preventDefault());
window.addEventListener('blur', releaseHeld);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) finish('Remote session ended when the app left the foreground.');
});
monitorSelect.addEventListener('change', () => {
  if (monitorSelect.value !== '') switchTo(Number(monitorSelect.value));
});
$('refresh').addEventListener('click', refreshDisplays);
$('end').addEventListener('click', () => finish());
control.addEventListener('click', () => {
  releaseHeld();
  if (viewOnly && (!firstMonitorList || monitors.update(performance.now()) !== 'ready' || !video.videoWidth ||
      session?.pc.connectionState !== 'connected' || session.controlChannel.readyState !== 'open')) {
    status('Wait for the remote display before enabling control.');
    return;
  }
  viewOnly = !viewOnly;
  control.textContent = viewOnly ? 'Enable control' : 'View only';
  control.setAttribute('aria-pressed', String(!viewOnly));
});
mode.addEventListener('change', releaseHeld);
$('fullscreen').addEventListener('click', () => {
  releaseHeld();
  const full = document.body.classList.toggle('fullscreen');
  $('fullscreen').textContent = full ? 'Show controls' : 'Fullscreen';
  $('fullscreen').setAttribute('aria-pressed', String(full));
});
function setZoom(value: number) {
  releaseHeld();
  zoom = Math.max(1, Math.min(4, value));
  video.style.width = `${zoom * 100}%`;
  video.style.height = `${zoom * 100}%`;
  $('zoom-fit').textContent = zoom === 1 ? 'Fit' : `Fit (${zoom.toFixed(1)}×)`;
  if (zoom === 1) { viewport.scrollTop = 0; viewport.scrollLeft = 0; }
  else mode.value = 'pan';
}
$('zoom-in').addEventListener('click', () => setZoom(zoom + 0.5));
$('zoom-out').addEventListener('click', () => setZoom(zoom - 0.5));
$('zoom-fit').addEventListener('click', () => setZoom(1));
function scroll(delta: number) {
  const p = lastPoint && lastPoint.x < video.videoWidth && lastPoint.y < video.videoHeight ? lastPoint : { x: Math.floor(video.videoWidth / 2), y: Math.floor(video.videoHeight / 2) };
  sendInput({ type: 'mouse_scroll', delta, ...p });
}
$('scroll-up').addEventListener('click', () => scroll(-3));
$('scroll-down').addEventListener('click', () => scroll(3));
for (const [button, panel] of [['keyboard', 'key-panel'], ['clipboard', 'clipboard-panel']]) {
  $(button).addEventListener('click', () => {
    releaseHeld();
    const hidden = $(panel).hidden = !$(panel).hidden;
    $(button).setAttribute('aria-expanded', String(!hidden));
  });
}
$('keys').addEventListener('click', e => {
  const button = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-key]');
  if (!button?.dataset.key) return;
  sendInput({ type: 'key_press', key: button.dataset.key, modifiers: button.dataset.modifier ? [button.dataset.modifier] : [] });
});
$('type-text').addEventListener('click', async () => {
  if (!inputReady() || isPasting || !text.value) return;
  if (!caps.supportsTypeText()) { status('This agent does not support text injection.'); return; }
  isPasting = true;
  try {
    await sendPasteText({
      text: text.value, supportsTypeText: true,
      sendControl: json => session?.controlChannel.send(json),
      sendInput: event => { sendInput({ ...event }); },
      onProgress: p => { if (p) status(`Sending text ${p.current}/${p.total}…`); },
      isCancelled: () => !inputReady(),
      yieldToUi: () => new Promise(resolve => setTimeout(resolve, 0)),
    });
    if (inputReady()) text.value = '';
  } catch { status('Text delivery failed.'); }
  finally { isPasting = false; }
});
$('send-clip').addEventListener('click', async () => {
  if (!inputReady() || !clipboard) { status('Enable control and wait for clipboard support.'); return; }
  try {
    const result = await clipboard.sendLocalClipboard();
    status(result.result === 'sent' ? 'Clipboard sent to PC.' : 'Clipboard not sent.');
  } catch { status('Clipboard transfer failed.'); }
});
$('receive-clip').addEventListener('click', async () => {
  if (!inputReady() || !clipboard) { status('Enable control and wait for clipboard support.'); return; }
  try {
    status(await clipboard.copyRemoteClipboard() ? 'Remote clipboard retrieved. Select text to copy.' : 'No supported remote clipboard text.');
  } catch { status('Could not retrieve clipboard text.'); }
});
$('select-clip').addEventListener('click', () => { clipText.focus(); clipText.select(); });
