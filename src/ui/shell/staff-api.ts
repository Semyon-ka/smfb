export const STAFF_API_V71 = '/staff/v71';

export function isStaffV71Path(path: string): boolean {
  return path.startsWith(STAFF_API_V71 + '/');
}

export function staffPath(path: string): string {
  if (!/^\/[a-z]/.test(path)) throw new Error('INVALID_STAFF_API_PATH');
  const parsed = new URL(path, 'https://staff.invalid');
  if (parsed.pathname + parsed.search !== path) throw new Error('INVALID_STAFF_API_PATH');
  return STAFF_API_V71 + path;
}

export const staffFetch: typeof fetch = (input, init) => {
  if (typeof input !== 'string') throw new Error('INVALID_STAFF_API_PATH');
  return globalThis.fetch(staffPath(input), init);
};
