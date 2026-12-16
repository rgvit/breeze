import { coreDownloadBytes, coreRequest } from '../api';

export const MAX_DOWNLOAD_BYTES = 1024 * 1024; // Agent file_read cap (shared constant).
export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024; // Agent file_write cap.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export type Drive = { mountPoint: string; label?: string; letter?: string };
export type RemoteFile = { name: string; path: string; type: 'file' | 'directory'; size?: number };
function base(deviceId: string) {
  if (!UUID.test(deviceId)) throw new Error('Invalid device ID.');
  return `/system-tools/devices/${deviceId}/files`;
}
function query(path: string) { return `?path=${encodeURIComponent(path)}`; }
export async function listFiles(deviceId: string, path: string, signal?: AbortSignal) {
  const result = await coreRequest<{ data?: RemoteFile[]; path?: string }>(base(deviceId) + query(path), { signal }, 45_000);
  // Preserve the authoritative path the agent actually listed (e.g. alias).
  return { path: result.path || path, data: Array.isArray(result.data)
    ? result.data.filter(item => item && typeof item.name === 'string' && typeof item.path === 'string' &&
        (item.type === 'directory' || item.type === 'file')) : [] };
}
export async function listDrives(deviceId: string, signal?: AbortSignal) {
  const result = await coreRequest<{ data?: Drive[] }>(base(deviceId) + '/drives', { signal });
  return Array.isArray(result.data) ? result.data.filter(d => d && typeof d.mountPoint === 'string' && d.mountPoint) : [];
}
export function downloadFile(deviceId: string, file: RemoteFile, signal?: AbortSignal) {
  if (file.type !== 'file' || (file.size !== undefined && file.size > MAX_DOWNLOAD_BYTES)) {
    throw new Error('The agent supports downloads of files up to 1 MB.');
  }
  return coreDownloadBytes(base(deviceId) + '/download' + query(file.path), MAX_DOWNLOAD_BYTES, signal);
}
export function uploadFile(deviceId: string, path: string, content: string, signal?: AbortSignal) {
  if (content.length > Math.ceil(MAX_UPLOAD_BYTES / 3) * 4) throw new Error('The agent supports uploads up to 4 MB.');
  return coreRequest(base(deviceId) + '/upload', {
    method: 'POST', body: JSON.stringify({ path, content, encoding: 'base64' }), signal,
  }, 60_000);
}
export function makeDirectory(deviceId: string, path: string, signal?: AbortSignal) {
  return coreRequest(base(deviceId) + '/mkdir', { method: 'POST', body: JSON.stringify({ path }), signal }, 45_000);
}
