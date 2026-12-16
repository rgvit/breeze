// Deliberately accept only an opaque device ID. Never accept a server URL,
// session, connect code, token, remote-control state or arbitrary route params.
export function parseRemoteDesktopLink(url: string): string | null {
  const match = /^rgvitbreeze:\/\/remote-desktop\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(url);
  return match ? match[1].toLowerCase() : null;
}
