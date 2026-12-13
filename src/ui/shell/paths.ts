// Only inert built assets are public. A prefix match would accidentally expose future UI APIs.
export const VISUAL_ASSETS = Object.freeze([
  ['onest-variable.ttf', 'font/ttf'],
  ['OFL-Onest.txt', 'text/plain; charset=utf-8'],
  ['LICENSE-Tabler.txt', 'text/plain; charset=utf-8'],
  ['clipboard-list.svg', 'image/svg+xml'], ['messages.svg', 'image/svg+xml'],
  ['flower.svg', 'image/svg+xml'], ['box.svg', 'image/svg+xml'],
  ['cash.svg', 'image/svg+xml'], ['users.svg', 'image/svg+xml'],
  ['settings.svg', 'image/svg+xml'], ['menu-2.svg', 'image/svg+xml'], ['logout.svg', 'image/svg+xml'],
] as const);
export const PUBLIC_SHELL_PATHS = Object.freeze(['/app', '/app/shell.js', '/app/shell.css',
  ...VISUAL_ASSETS.map(([file]) => `/app/assets/${file}`)]);
export function isPublicShellPath(path: string, method: string): boolean {
  return ['GET', 'HEAD'].includes(method) && PUBLIC_SHELL_PATHS.includes(path);
}
