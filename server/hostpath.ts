/**
 * 跨平台宿主机路径工具。
 * EDock 通过 docker.sock 创建 bind mount，写入的是「宿主机路径」，不是容器内路径，
 * 因此这里统一处理 Linux / NAS 的 /volume1/... 与 Windows 的 C:/... 两种写法。
 */
const WINDOWS_DRIVE = /^([A-Za-z]):[\\/](.*)$/;

/** 规范化宿主机路径：统一斜杠、去掉多余分隔符和 . / .. 段。 */
export function normalizeHostPath(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return '';
  const drive = trimmed.match(WINDOWS_DRIVE);
  if (drive) {
    const rest = drive[2].replace(/\\/g, '/').split('/').filter((part) => part && part !== '.' && part !== '..');
    return `${drive[1].toUpperCase()}:/${rest.join('/')}`;
  }
  const unix = trimmed.replace(/\\/g, '/');
  const parts = unix.split('/');
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      stack.pop();
      continue;
    }
    stack.push(part);
  }
  return `/${stack.join('/')}`;
}

export function isAbsoluteHostPath(input: string): boolean {
  const trimmed = input.trim();
  return trimmed.startsWith('/') || WINDOWS_DRIVE.test(trimmed);
}

export function hasTraversal(input: string): boolean {
  return input.replace(/\\/g, '/').split('/').includes('..');
}

/** candidate 是否位于 root 之内（含 root 自身）。 */
export function isPathInside(candidate: string, root: string): boolean {
  const child = normalizeHostPath(candidate);
  const parent = normalizeHostPath(root);
  if (!child || !parent) return false;
  if (parent === '/') return child.startsWith('/');
  const driveRoot = parent.match(/^([A-Za-z]):\/$/);
  if (driveRoot) return child.toUpperCase().startsWith(`${driveRoot[1].toUpperCase()}:/`);
  if (/^[A-Za-z]:/.test(parent)) {
    return child.toUpperCase() === parent.toUpperCase() || child.toUpperCase().startsWith(`${parent.toUpperCase()}/`);
  }
  return child === parent || child.startsWith(`${parent}/`);
}

const BLOCKED_UNIX = [
  '/etc', '/usr', '/bin', '/sbin', '/var', '/proc', '/sys', '/dev', '/boot', '/root',
  '/Windows', '/Program Files', '/Program Files (x86)',
];

/** 明确禁止把系统根或系统目录（含其子目录）设为可写数据目录。 */
export function isDangerousHostPath(input: string): boolean {
  const value = normalizeHostPath(input);
  if (!value || value === '/') return true;
  if (BLOCKED_UNIX.some((root) => isPathInside(value, root))) return true;
  if (/^[A-Za-z]:\/?$/.test(value)) return true;
  const upper = value.toUpperCase();
  return upper.startsWith('C:/WINDOWS') || upper.startsWith('C:/PROGRAM FILES') || upper.startsWith('C:/USERS');
}

/** 模板中的应用内相对目录：禁止绝对路径、.. 与反斜杠。 */
export function normalizeRelativePath(input: string): string {
  const value = input.trim();
  if (!value || isAbsoluteHostPath(value) || hasTraversal(value) || value.includes('\\')) return '';
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value)) return '';
  const parts = value.split('/').filter(Boolean);
  if (!parts.length || parts.some((part) => part === '.' || part === '..')) return '';
  return parts.join('/');
}
