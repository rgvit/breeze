import { describe, expect, it } from 'vitest';
import { rgvitAndroidHandoff } from './rgvitAndroidHandoff';

const id = '01234567-89ab-cdef-0123-456789abcdef';
const origin = 'https://breeze.rgvit.net';
describe('RGV IT Android handoff', () => {
  it('targets the integrated app without a session credential', () => {
    expect(rgvitAndroidHandoff(id, origin, 'Mozilla/5.0 (Linux; Android 17)'))
      .toBe('intent://remote-desktop/' + id + '#Intent;scheme=rgvitbreeze;package=net.rgvit.breeze;end');
  });
  it('supports Android Chrome desktop-site mode via UA client hints', () => {
    expect(rgvitAndroidHandoff(id, origin, 'Linux x86_64', 'Android')).not.toBeNull();
  });
  it('leaves desktop and other installations unchanged', () => {
    expect(rgvitAndroidHandoff(id, origin, 'Windows NT 10.0')).toBeNull();
    expect(rgvitAndroidHandoff(id, 'https://other.example.org', 'Android')).toBeNull();
    expect(rgvitAndroidHandoff(id + '?token=secret', origin, 'Android')).toBeNull();
  });
});
