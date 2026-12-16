import { describe, expect, it } from 'vitest';
import { joinFilePath, parentFilePath, safeFileName } from './filePaths';
describe('remote file paths', () => {
  it('joins file names on Windows and POSIX paths', () => {
    expect(joinFilePath('C:\\', 'notes.txt')).toBe('C:\\notes.txt');
    expect(joinFilePath('C:\\Temp', 'foo.txt')).toBe('C:\\Temp\\foo.txt');
    expect(joinFilePath('/tmp', 'foo.txt')).toBe('/tmp/foo.txt');
  });
  it('rejects separators, traversal and Windows device names', () => {
    for (const name of ['..', '.', 'a/b', 'a\\b', 'CON.txt', 'LPT1', 'file.','a:b']) {
      expect(safeFileName(name)).toBe(false);
      expect(() => joinFilePath('C:\\Temp',name)).toThrow();
    }
  });
  it('does not pass the drive or POSIX root', () => {
    expect(parentFilePath('C:\\')).toBe('C:\\');
    expect(parentFilePath('C:\\Temp')).toBe('C:\\');
    expect(parentFilePath('/')).toBe('/');
    expect(parentFilePath('/tmp/path')).toBe('/tmp');
    expect(parentFilePath('\\\\server\\share')).toBe('\\\\server\\share');
  });
});
