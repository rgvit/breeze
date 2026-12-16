import { useCallback, useEffect, useRef, useState } from 'react';
import type { RefAttributes } from 'react';
import { AppState, Platform, Pressable, Text, View, StyleSheet, type ViewProps } from 'react-native';
import { useIsFocused } from '@react-navigation/native';
import { requireNativeView } from 'expo';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import type { SystemsStackParamList } from '../../navigation/MainNavigator';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { onDeviceBlocked } from '../../services/api';
import { onSessionGenerationChange } from '../../services/sessionGeneration';
import { createNativeDesktopBroker } from '../../services/remoteDesktop/nativeBroker';
import type { DesktopSessionBroker } from '../../services/remoteDesktop/broker';

type ViewerRef = {
  sendMessage: (payload: string) => Promise<void>;
  close: () => Promise<void>;
};
type ViewerEvent = { nativeEvent: { data: string } };
type ViewerProps = ViewProps & RefAttributes<ViewerRef> & {
  onMessage: (event: ViewerEvent) => void;
  onFatal: (event: ViewerEvent) => void;
};

// Do not resolve an Android-only native view on iOS.
const NativeViewer = Platform.OS === 'android'
  ? requireNativeView<ViewerProps>('BreezeViewer')
  : null;

type Props = NativeStackScreenProps<SystemsStackParamList, 'SystemsRemoteDesktop'>;
type Phase = 'idle' | 'authorizing' | 'viewer' | 'ended';

export function RemoteDesktopScreen({ route, navigation }: Props) {
  const { deviceId, deviceName } = route.params;
  const focused = useIsFocused();
  const insets = useSafeAreaInsets();
  const [phase, setPhase] = useState<Phase>('idle');
  const [notice, setNotice] = useState('');
  const [viewAttempt, setViewAttempt] = useState(0);
  const broker = useRef<DesktopSessionBroker | null>(null);
  const view = useRef<ViewerRef | null>(null);
  const owner = useRef(0);
  const sessionId = useRef<string | null>(null);
  const ready = useRef(false);
  const handshakeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mounted = useRef(true);
  const inFlight = useRef(new Set<number>());

  const end = useCallback((reason = 'Remote session ended.') => {
    ++owner.current;
    clearTimeout(handshakeTimer.current);
    broker.current?.close();
    broker.current = null;
    sessionId.current = null;
    ready.current = false;
    inFlight.current.clear();
    const nativeView = view.current;
    if (nativeView) {
      void nativeView.close().catch(() => {});
    }
    if (mounted.current) {
      setNotice(reason);
      setPhase('ended');
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    const state = AppState.addEventListener('change', next => {
      if (next !== 'active' && broker.current) end('Session ended when the app left the foreground.');
    });
    // Android alerts and WebView pickers may also blur the Activity; release
    // all input and require explicit re-enable, rather than killing the session
    // when the operator opens its display picker. A real background transition
    // above still ends the session.
    const blur = AppState.addEventListener('blur', () => {
      if (broker.current && ready.current && view.current) {
        void view.current.sendMessage(JSON.stringify({ type: 'pauseInput' }))
          .catch(() => end('Remote viewer communication stopped.'));
      }
    });
    const blocked = onDeviceBlocked(() => end('Session ended: this mobile device was blocked.'));
    const revoked = onSessionGenerationChange(() => end('Session ended: authentication changed.'));
    return () => {
      mounted.current = false;
      state.remove();
      blur.remove();
      blocked();
      revoked();
      end();
    };
  }, [end]);

  useEffect(() => {
    if (!focused && broker.current) end();
  }, [focused, end]);

  const connect = useCallback(async () => {
    if (!NativeViewer || broker.current || !focused || AppState.currentState !== 'active') return;
    const attempt = ++owner.current;
    setPhase('authorizing');
    setNotice('');
    const next = createNativeDesktopBroker(reason => {
      if (owner.current === attempt) end(reason);
    });
    broker.current = next;
    try {
      const result = await next.start(deviceId);
      if (owner.current !== attempt) { next.close(); return; }
      sessionId.current = result.sessionId;
      setViewAttempt(attempt);
      setPhase('viewer');
      handshakeTimer.current = setTimeout(() => {
        if (owner.current === attempt && !ready.current) end('The bundled viewer did not start.');
      }, 15_000);
    } catch (error) {
      if (owner.current === attempt) end(error instanceof Error ? error.message : 'Desktop session authorization failed.');
    }
  }, [deviceId, focused, end]);

  const reply = useCallback(async (attempt: number, payload: Record<string, unknown>) => {
    if (owner.current !== attempt || !view.current) return;
    try { await view.current.sendMessage(JSON.stringify(payload)); }
    catch { if (owner.current === attempt) end('Remote viewer communication stopped.'); }
  }, [end]);

  const onMessage = useCallback((event: ViewerEvent, attempt: number) => {
    if (attempt !== owner.current) return;
    const active = broker.current;
    if (!active || typeof event.nativeEvent.data !== 'string' || event.nativeEvent.data.length > 256 * 1024) return;
    let msg: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(event.nativeEvent.data);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch { return; }
    if (msg.type === 'ready' && sessionId.current && !ready.current) {
      ready.current = true;
      clearTimeout(handshakeTimer.current);
      void reply(attempt, { type: 'start', sessionId: sessionId.current });
    } else if (msg.type === 'ended') {
      end(typeof msg.reason === 'string' ? msg.reason.slice(0, 500) : 'Remote session ended.');
    } else if (msg.type === 'signal' && ready.current &&
               typeof msg.id === 'number' && Number.isSafeInteger(msg.id) && msg.id > 0) {
      const id = msg.id;
      if (inFlight.current.has(id)) return;
      if (inFlight.current.size >= 64) {
        void reply(attempt, { type: 'reply', id, error: 'Too many pending viewer operations.' });
        return;
      }
      inFlight.current.add(id);
      void active.signal(msg.operation, msg.body)
        .then(result => reply(attempt, { type: 'reply', id, ...result }))
        .catch(() => reply(attempt, { type: 'reply', id, error: 'Remote signaling was declined or unavailable.' }))
        .finally(() => { if (owner.current === attempt) inFlight.current.delete(id); });
    }
  }, [end, reply]);

  return (
    <View style={[styles.container, { paddingTop: insets.top, paddingBottom: insets.bottom,
      paddingLeft: insets.left, paddingRight: insets.right }]}>
      <View style={styles.header}>
        <Pressable accessibilityRole="button" onPress={() => { end(); navigation.goBack(); }} style={styles.button}>
          <Text style={styles.buttonText}>‹ Back</Text>
        </Pressable>
        <Text numberOfLines={1} style={styles.title}>{deviceName}</Text>
        {(phase === 'viewer' || phase === 'authorizing') && (
          <Pressable accessibilityRole="button" onPress={() => end()} style={[styles.button, styles.hangup]}>
            <Text style={styles.buttonText}>Disconnect</Text>
          </Pressable>
        )}
      </View>
      {phase === 'viewer' && NativeViewer ? (
        <NativeViewer key={viewAttempt} ref={view} style={styles.viewer}
          onMessage={event => onMessage(event, viewAttempt)}
          onFatal={event => { if (owner.current === viewAttempt) end(event.nativeEvent.data || 'The remote viewer stopped.'); }} />
      ) : (
        <View style={styles.center}>
          <Text style={styles.title}>{phase === 'authorizing' ? 'Authorizing remote session…' : 'Remote desktop'}</Text>
          <Text style={styles.notice}>{notice || (!NativeViewer
            ? 'Remote desktop is currently available on Android.'
            : 'Start a new session using your current Breeze account. Site permissions and remote user consent still apply.')}</Text>
          {NativeViewer && phase !== 'authorizing' && (
            <Pressable accessibilityRole="button" onPress={() => void connect()} style={[styles.button, styles.connect]}>
              <Text style={styles.buttonText}>{phase === 'ended' ? 'Reconnect' : 'Connect'}</Text>
            </Pressable>
          )}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#101418' },
  header: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 8, backgroundColor: '#202832' },
  title: { flexShrink: 1, color: '#f4f7fc', fontSize: 17, fontWeight: '600' },
  button: { minHeight: 44, paddingHorizontal: 13, borderRadius: 7, backgroundColor: '#283542', justifyContent: 'center' },
  buttonText: { color: '#f4f7fc', fontWeight: '600' },
  hangup: { backgroundColor: '#a42e3a' },
  connect: { backgroundColor: '#205c91' },
  viewer: { flex: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 18, padding: 24 },
  notice: { color: '#c6d1dd', fontSize: 15, textAlign: 'center' },
});
