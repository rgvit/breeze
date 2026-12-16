// File names are single components, never relative path expressions. The API
// and the endpoint's file policy remain authoritative.
export function safeFileName(name: string): boolean {
  if (!name || name.length > 255 || name === '.' || name === '..' ||
      /[\\/:*?"<>|\u0000-\u001f]/.test(name) || /[. ]$/.test(name)) return false;
  return !/^(CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[0-9¹²³]|LPT[0-9¹²³])(?:\.|$)/i.test(name);
}
export function joinFilePath(parent: string, name: string): string {
  if (!safeFileName(name)) throw new Error('The file name is not valid.');
  const sep = /^[A-Za-z]:|^\\\\/.test(parent) ? '\\' : '/';
  return parent.endsWith(sep) ? parent + name : parent + sep + name;
}
export function parentFilePath(path: string): string {
  const sep = /^[A-Za-z]:|^\\\\/.test(path) ? '\\' : '/';
  if (sep === '\\' && /^[A-Za-z]:\\?$/.test(path)) return path.slice(0, 2) + '\\';
  const trimmed = path.replace(/[\\/]+$/, '');
  if (sep === '\\' && path.startsWith('\\\\') && trimmed.slice(2).split('\\').filter(Boolean).length <= 2) return path;
  const index = trimmed.lastIndexOf(sep);
  if (index < 0) return path;
  if (sep === '\\' && index === 2 && /^[A-Za-z]:/.test(trimmed)) return trimmed.slice(0, 3);
  return trimmed.slice(0, index) || sep;
}
