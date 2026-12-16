import { describe, expect, it } from 'vitest';
import { parseRemoteDesktopLink } from './remoteDesktopLink';

const id = '01234567-89ab-cdef-0123-456789abcdef';
describe('RGV IT Android remote-desktop links', () => {
  it('accepts only the expected device path', () => {
    expect(parseRemoteDesktopLink('rgvitbreeze://remote-desktop/' + id)).toBe(id);
    expect(parseRemoteDesktopLink('rgvitbreeze://remote-desktop/' + id.toUpperCase())).toBe(id);
  });
  it.each([
    'breeze://remote-desktop/' + id,
    'https://remote-desktop/' + id,
    'rgvitbreeze://remote-desktop/' + id + '?token=secret',
    'rgvitbreeze://remote-desktop/' + id + '#other',
    'rgvitbreeze://remote-desktop/' + id + '/',
    'rgvitbreeze://remote-desktop/../' + id,
    'rgvitbreeze://remote-desktop/not-an-id',
    'rgvitbreeze://user@remote-desktop/' + id,
  ])('rejects %s', url => expect(parseRemoteDesktopLink(url)).toBeNull());
});
