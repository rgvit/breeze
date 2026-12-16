// RGV IT deployment only; other installations and desktop browsers keep
// their existing viewer/third-party flow. Intent pins the Android package.
export function rgvitAndroidHandoff(deviceId: string, origin: string, userAgent: string, platform?: string): string | null {
  if (origin !== 'https://breeze.rgvit.net' ||
      !(/Android/i.test(userAgent) || platform === 'Android') ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(deviceId)) return null;
  return `intent://remote-desktop/${deviceId.toLowerCase()}#Intent;scheme=rgvitbreeze;package=net.rgvit.breeze;end`;
}
