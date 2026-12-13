import { readFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import type { Database } from 'better-sqlite3';
import { withSessionAccess, readAccess } from '../../access/policy.js';
import { CommandError } from '../../platform/commands.js';
import type { CommandContext } from '../../platform/commands.js';
import { VISUAL_ASSETS } from './paths.js';

const html = `<!doctype html>
<html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, interactive-widget=resizes-content">
<title>SMFB · Рабочее место</title><link rel="stylesheet" href="/app/shell.css">
</head><body><div id="app"><p>Открываем рабочее место…</p></div>
<noscript>Для работы необходим JavaScript. Без него операции не выполняются.</noscript>
<script type="module" src="/app/shell.js"></script></body></html>`;
const policy = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' blob:; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'";

export function installShell(api: FastifyInstance, db: Database, locationId: string, canOpenToday?: (actor: CommandContext) => boolean): void {
  for (const [path, contentType, asset] of [
    ['/app', 'text/html; charset=utf-8', null],
    ['/app/shell.js', 'text/javascript; charset=utf-8', 'shell.js'],
    ['/app/shell.css', 'text/css; charset=utf-8', 'shell.css'],
    ...VISUAL_ASSETS.map(([file, type]) => [`/app/assets/${file}`, type, `assets/${file}`] as const),
  ] as const) {
    api.get(path, (_request, reply) => {
      reply.header('content-security-policy', policy).header('referrer-policy', 'no-referrer')
        .header('x-frame-options', 'DENY').type(contentType);
      // Fixed URLs only; there is no user-controlled path, directory listing, fallback or source map.
      return asset === null ? html : readFileSync(new URL(`../public/${asset}`, import.meta.url));
    });
  }
  api.get('/ui/context', request => withSessionAccess(db, request.session.sessionId, locationId, ctx => {
    const access = readAccess(db, ctx);
    const account = db.prepare<[string, string], { login: string }>('SELECT login FROM staff_accounts WHERE tenant_id=? AND id=?').get(ctx.tenantId, ctx.actorId);
    const point = db.prepare<[string, string], { name: string; kind: 'store' | 'warehouse' }>('SELECT name,kind FROM locations WHERE tenant_id=? AND id=?').get(ctx.tenantId, ctx.locationId);
    if (!account || !point) throw new CommandError('FORBIDDEN');
    // Current server supports one configured point; do not pretend that choosing a card grants another.
    // All identity, assignment and point fields are read in the same live authorization transaction.
    return { actorId: ctx.actorId, tenantId: ctx.tenantId, login: account.login,
      location: { id: ctx.locationId, name: point.name, kind: point.kind }, access,
      ...(canOpenToday?.(ctx) ? { today: true } : {}) };
  }));
}
