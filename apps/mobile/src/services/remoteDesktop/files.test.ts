import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../api', () => ({ coreRequest: vi.fn(), coreDownloadBytes: vi.fn() }));
import { coreRequest, coreDownloadBytes } from '../api';
import { downloadFile, listFiles, uploadFile, makeDirectory, MAX_DOWNLOAD_BYTES, MAX_UPLOAD_BYTES } from './files';

const ID = '11111111-1111-1111-1111-111111111111';
describe('native file manager API', () => {
  beforeEach(() => { vi.mocked(coreRequest).mockReset(); vi.mocked(coreDownloadBytes).mockReset(); });
  it('queries a single selected device with encoded remote path', async () => {
    vi.mocked(coreRequest).mockResolvedValueOnce({ path: 'C:\\Temp', data: [{ name: 'note', type: 'file', path: 'C:\\Temp\\note' }, { bad: true }] });
    expect(await listFiles(ID, 'C:\\Temp')).toEqual({ path: 'C:\\Temp', data: [{ name: 'note', type: 'file', path: 'C:\\Temp\\note' }] });
    expect(coreRequest).toHaveBeenCalledWith(`/system-tools/devices/${ID}/files?path=C%3A%5CTemp`, { signal: undefined }, 45000);
    await expect(listFiles('../different', '/')).rejects.toThrow();
  });
  it('rejects oversized downloads before invoking the API', () => {
    expect(() => downloadFile(ID, { name: 'huge', path: '/huge', type: 'file', size: MAX_DOWNLOAD_BYTES + 1 })).toThrow();
    expect(coreDownloadBytes).not.toHaveBeenCalled();
  });
  it('downloads bytes through the hardened API and passes bounded limits', () => {
    void downloadFile(ID, { name: 'a', type: 'file', path: '/x a' });
    expect(coreDownloadBytes).toHaveBeenCalledWith(`/system-tools/devices/${ID}/files/download?path=%2Fx%20a`, MAX_DOWNLOAD_BYTES, undefined);
  });
  it('does not send an upload beyond the agent cap; writes only fixed endpoints', () => {
    expect(() => uploadFile(ID, '/large', 'x'.repeat(Math.ceil(MAX_UPLOAD_BYTES / 3) * 4 + 1))).toThrow();
    expect(coreRequest).not.toHaveBeenCalled();
    void uploadFile(ID, '/selected', 'YQ==');
    expect(coreRequest).toHaveBeenCalledWith(`/system-tools/devices/${ID}/files/upload`, {
      method: 'POST', body: JSON.stringify({ path: '/selected', content: 'YQ==', encoding: 'base64' }), signal: undefined,
    }, 60000);
    void makeDirectory(ID, '/folder');
    expect(coreRequest).toHaveBeenCalledWith(`/system-tools/devices/${ID}/files/mkdir`, {
      method: 'POST', body: JSON.stringify({ path: '/folder' }), signal: undefined,
    }, 45000);
  });
});
