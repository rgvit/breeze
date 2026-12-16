import { useEffect } from 'react';
import { Alert, Linking, Platform } from 'react-native';
import { getDevice } from '../services/api';
import { navigationRef } from './navigationRef';
import { parseRemoteDesktopLink } from './remoteDesktopLink';
import { store } from '../store';

const TTL_MS = 120_000;
let pending: { deviceId: string; receivedAt: number } | null = null;
let wake: (() => void) | null = null;

/** Capture links even while sign-in, onboarding or approval gates are visible. */
export function useCaptureRemoteDesktopLinks() {
  useEffect(() => {
    if (Platform.OS !== 'android') return;
    let active = true;
    let receivedEvent = false;
    const receive = (url: string) => {
      const deviceId = parseRemoteDesktopLink(url);
      if (!deviceId) return;
      pending = { deviceId, receivedAt: Date.now() };
      wake?.();
    };
    const sub = Linking.addEventListener('url', event => {
      receivedEvent = true;
      receive(event.url);
    });
    void Linking.getInitialURL().then(url => {
      if (active && !receivedEvent && url) receive(url);
    }).catch(() => {});
    return () => { active = false; sub.remove(); pending = null; };
  }, []);
}

/** Only MainNavigator may consume links, after the normal app gates permit it. */
export function useRemoteDesktopLinkNavigation() {
  useEffect(() => {
    if (Platform.OS !== 'android') return;
    let active = true;
    let busy = false;
    const drain = async () => {
      if (!active || busy || !pending || !navigationRef.isReady()) return;
      const link = pending;
      pending = null;
      if (Date.now() - link.receivedAt > TTL_MS) return;
      const token = store.getState().auth.token;
      if (!token) return;
      busy = true;
      try {
        // Resolve the label and authorization from the authenticated server,
        // not from a sender-controlled URL. The actual connection still needs
        // an explicit Connect tap and the ordinary native broker checks.
        const device = await getDevice(link.deviceId);
        if (!active || pending || !navigationRef.isReady() ||
            store.getState().auth.token !== token || Date.now() - link.receivedAt > TTL_MS) return;
        if (device.id.toLowerCase() !== link.deviceId) return;
        navigationRef.navigate('SystemsTab', {
          screen: 'SystemsRemoteDesktop', initial: false,
          params: { deviceId: device.id, deviceName: device.hostname || device.name },
        });
      } catch {
        if (active && store.getState().auth.token === token && !pending) {
          Alert.alert('Remote desktop', 'This device is unavailable or your account cannot access it.');
        }
      } finally {
        busy = false;
        if (active && pending) void drain();
      }
    };
    const notify = () => { void drain(); };
    wake = notify;
    // Child navigators may not register with the container until after mount.
    const timer = setInterval(notify, 500);
    notify();
    return () => {
      active = false;
      clearInterval(timer);
      if (wake === notify) wake = null;
    };
  }, []);
}
