import { randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import { CommandError, parseCommand } from '../platform/commands.js';
import type { Command, CommandContext, CommandDefinition, Data, Snapshot } from '../platform/commands.js';
import { executeSessionCommand } from '../access/sessions.js';
import { permissionList, requireObject, requirePermissions, requireTransaction, withSessionAccess } from '../access/policy.js';
import type { Permission } from '../access/policy.js';
import { transaction } from '../database/transaction.js';
import { digest, normalizeImage, MEDIA_LIMITS } from './image.js';
import type { CheckedImage } from './image.js';

export type MediaTarget = Readonly<{
  kind: string; importOnly?: boolean; readPermissions: readonly Permission[]; writePermissions: readonly Permission[];
  // Trusted synchronous DOMAIN lookup, including actual child->parent relation. Never echo request IDs.
  resolve: (db: Database, context: CommandContext, id: string) => Readonly<{ tenantId: string; locationId: string; id: string }> | null;
  // Synchronous domain effect in the same writer as link and its receipt.
  onLink?: (db: Database, context: CommandContext, targetId: string, mediaId: string) => void;
}>;
type Options = Parameters<typeof executeSessionCommand>[5];
type Row = { tenant_id: string; location_id: string; id: string; actor_id: string; target_kind: string; target_id: string;
  source_bytes: number; source_hash: string; complete_command_id: string; state: 'pending' | 'ready' | 'linked' | 'expired';
  version: number; expires_at: number; body_hash: string | null; width: number | null; height: number | null; bytes: number };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const hashPattern = /^[0-9a-f]{64}$/;
const rowColumns = 'tenant_id,location_id,id,actor_id,target_kind,target_id,source_bytes,source_hash,complete_command_id,state,version,expires_at,body_hash,width,height,coalesce(length(body),0) AS bytes';
const fail = (code: ConstructorParameters<typeof CommandError>[0]): never => { throw new CommandError(code); };
const metadata = (row: Row): Data => ({ id: row.id, targetKind: row.target_kind, targetId: row.target_id,
  state: row.state, version: row.version, width: row.width, height: row.height, bytes: row.bytes });

// ponytail: bounded BLOBs in the existing private SQLite store make bytes + readiness + receipt atomic.
// Move blobs behind a crash-safe object-store boundary only when measured DB/backup/load limits require it.
export class MediaService {
  private readonly targets = new Map<string, MediaTarget>();
  constructor(private readonly db: Database, definitions: readonly MediaTarget[] = []) {
    for (const target of definitions) {
      const lists = [target.readPermissions, target.writePermissions];
      if (!/^[a-z][a-z0-9-]{1,47}$/.test(target.kind) || this.targets.has(target.kind) ||
          lists.some(list => !permissionList(list) || !list.some(right => right.startsWith('section.')) || list.length < 2) ||
          typeof target.resolve !== 'function' || ['AsyncFunction', 'AsyncGeneratorFunction'].includes(target.resolve.constructor.name) ||
          (target.onLink !== undefined && (typeof target.onLink !== 'function' ||
            ['AsyncFunction', 'AsyncGeneratorFunction'].includes(target.onLink.constructor.name)))) fail('INTERNAL_ERROR');
      this.targets.set(target.kind, Object.freeze({ kind: target.kind, importOnly: target.importOnly === true, resolve: target.resolve,
        readPermissions: Object.freeze([...target.readPermissions]), writePermissions: Object.freeze([...target.writePermissions]),
        ...(target.onLink ? { onLink: target.onLink } : {}) }));
    }
  }
  private row(context: CommandContext, id: string): Row | null {
    if (typeof id !== 'string' || !uuid.test(id)) return fail('VALIDATION_ERROR');
    return this.db.prepare<[string, string], Row>(`SELECT ${rowColumns} FROM media_uploads WHERE tenant_id=? AND id=?`).get(context.tenantId, id) ?? null;
  }
  private target(context: CommandContext, kind: string, id: string, write: boolean): void {
    const definition = this.targets.get(kind);
    if (!definition) fail('FORBIDDEN');
    requirePermissions(this.db, context, [write ? 'media.write' : 'media.read',
      ...definition![write ? 'writePermissions' : 'readPermissions']]);
    const object = definition!.resolve(this.db, context, id);
    if (object && typeof object === 'object' && 'then' in object) {
      void Promise.resolve(object).catch(() => {}); fail('INTERNAL_ERROR');
    }
    requireObject(context, id, object);
  }
  private authorized(context: CommandContext, id: string, write: boolean): Row {
    const row = this.row(context, id);
    if (!row || row.location_id !== context.locationId) return fail('FORBIDDEN');
    this.target(context, row.target_kind, row.target_id, write);
    if ((write || row.state !== 'linked') && row.actor_id !== context.actorId) return fail('FORBIDDEN');
    return row;
  }
  private live(row: Row): void {
    if (row.state === 'expired' || (row.state !== 'linked' && row.expires_at <= Date.now())) fail('NOT_FOUND');
  }
  private snapshot(context: CommandContext, id: string): Snapshot | null {
    const row = this.row(context, id);
    return row ? { version: row.version, data: metadata(row) } : null;
  }
  private reservedBytes(tenantId: string): number {
    return this.db.prepare<[number, string], { n: number }>("SELECT coalesce(sum(CASE WHEN state='pending' THEN ? ELSE coalesce(length(body),0) END),0) n FROM media_uploads WHERE tenant_id=?")
      .get(MEDIA_LIMITS.outputBytes, tenantId)!.n;
  }
  prepare(sessionId: string, locationId: string, input: unknown, options?: Options) {
    const definition: CommandDefinition = {
      type: 'media.prepare',
      validate: p => Object.keys(p).length === 4 && typeof p.targetKind === 'string' && typeof p.targetId === 'string' && uuid.test(p.targetId) &&
        typeof p.sourceHash === 'string' && hashPattern.test(p.sourceHash) && typeof p.sourceBytes === 'number' &&
        Number.isInteger(p.sourceBytes) && p.sourceBytes > 0 && p.sourceBytes <= MEDIA_LIMITS.inputBytes,
      authorize: (_db, ctx, cmd) => {
        const kind = cmd.payload.targetKind as string;
        if (this.targets.get(kind)?.importOnly) fail('FORBIDDEN');
        this.target(ctx, kind, cmd.payload.targetId as string, true);
        const old = this.row(ctx, cmd.objectId);
        if (old && old.actor_id !== ctx.actorId) fail('FORBIDDEN');
        return true;
      },
      read: (_db, ctx, cmd) => this.snapshot(ctx, cmd.objectId),
      apply: (_db, ctx, cmd, current) => {
        if (current || cmd.expectedVersion !== 0) fail('VALIDATION_ERROR');
        const pending = this.db.prepare<[string, string], { n: number }>("SELECT count(*) n FROM media_uploads WHERE tenant_id=? AND actor_id=? AND state IN ('pending','ready')").get(ctx.tenantId, ctx.actorId)!.n;
        if (pending >= MEDIA_LIMITS.pendingPerActor || this.reservedBytes(ctx.tenantId) + MEDIA_LIMITS.outputBytes > MEDIA_LIMITS.reservedBytesPerTenant) fail('TEMPORARILY_BUSY');
        const now = Date.now();
        this.db.prepare(`INSERT INTO media_uploads (tenant_id,location_id,id,actor_id,target_kind,target_id,source_bytes,source_hash,complete_command_id,state,version,created_at,expires_at)
          VALUES (?,?,?,?,?,?,?,?,?,'pending',1,?,?)`).run(ctx.tenantId, ctx.locationId, cmd.objectId, ctx.actorId,
          cmd.payload.targetKind, cmd.payload.targetId, cmd.payload.sourceBytes, cmd.payload.sourceHash, randomUUID(), now, now + MEDIA_LIMITS.temporaryTtlMs);
      },
      project: (_db, ctx, cmd, data) => { this.authorized(ctx, cmd.objectId, true); return data; },
    };
    return executeSessionCommand(this.db, sessionId, locationId, input, definition, options);
  }
  uploadSize(sessionId: string, locationId: string, id: string): number {
    return withSessionAccess(this.db, sessionId, locationId, ctx => {
      const row = this.authorized(ctx, id, true); this.live(row); return row.source_bytes;
    });
  }
  async complete(sessionId: string, locationId: string, id: string, input: Buffer, options?: Options,
    cancellation?: Readonly<{ signal: AbortSignal; deadline: number }>) {
    const checkCancellation = () => {
      if (cancellation && (cancellation.signal.aborted || Date.now() >= cancellation.deadline)) fail('TEMPORARILY_BUSY');
    };
    checkCancellation();
    const row = withSessionAccess(this.db, sessionId, locationId, ctx => { const row = this.authorized(ctx, id, true); this.live(row); return row; });
    if (!Buffer.isBuffer(input) || input.length !== row.source_bytes || input.length > MEDIA_LIMITS.inputBytes) return fail('VALIDATION_ERROR');
    const owned = Buffer.from(input);
    if (digest(owned) !== row.source_hash) return fail('VALIDATION_ERROR');
    const image = row.state === 'pending' ? await normalizeImage(owned) : null;
    // A disconnected/expired HTTP upload cannot publish a late result after asynchronous decoding.
    checkCancellation();
    const cmd: Command = { schemaVersion: 1, commandId: row.complete_command_id, objectId: id,
      type: 'media.complete', expectedVersion: 1, payload: { sourceHash: row.source_hash } };
    return executeSessionCommand(this.db, sessionId, locationId, cmd, this.completeDefinition(image, checkCancellation), options);
  }
  private completeDefinition(image: CheckedImage | null, checkCancellation: () => void): CommandDefinition {
    return {
      type: 'media.complete', validate: p => Object.keys(p).length === 1 && typeof p.sourceHash === 'string' && hashPattern.test(p.sourceHash),
      // BEGIN IMMEDIATE can block the event loop: signal alone would miss an elapsed deadline.
      authorize: (_db, ctx, cmd) => { checkCancellation(); const row = this.authorized(ctx, cmd.objectId, true); this.live(row); return row.source_hash === cmd.payload.sourceHash; },
      read: (_db, ctx, cmd) => this.snapshot(ctx, cmd.objectId),
      apply: (_db, ctx, cmd) => {
        checkCancellation();
        if (!image) fail('INTERNAL_ERROR');
        this.db.prepare("UPDATE media_uploads SET state='ready',version=2,body=?,body_hash=?,width=?,height=? WHERE tenant_id=? AND id=? AND state='pending'")
          .run(image!.bytes, image!.hash, image!.width, image!.height, ctx.tenantId, cmd.objectId);
      },
      project: (_db, ctx, cmd, data) => { checkCancellation(); this.authorized(ctx, cmd.objectId, true); return data; },
    };
  }
  link(sessionId: string, locationId: string, input: unknown, options?: Options) {
    const definition: CommandDefinition = {
      type: 'media.link', validate: p => Object.keys(p).length === 0,
      authorize: (_db, ctx, cmd) => { const row = this.authorized(ctx, cmd.objectId, true); this.live(row); return true; },
      read: (_db, ctx, cmd) => this.snapshot(ctx, cmd.objectId),
      apply: (_db, ctx, cmd) => {
        const row = this.authorized(ctx, cmd.objectId, true);
        if (row.state !== 'ready') fail('VALIDATION_ERROR');
        this.checkedBytes(row); // Broken restore/corruption is not a successful attachment.
        const bound: unknown = this.targets.get(row.target_kind)?.onLink?.(this.db, ctx, row.target_id, row.id);
        if (bound !== undefined) {
          void Promise.resolve(bound).catch(() => {});
          fail('INTERNAL_ERROR');
        }
        this.db.prepare("UPDATE media_uploads SET state='linked',version=version+1 WHERE tenant_id=? AND id=?").run(ctx.tenantId, cmd.objectId);
      },
      project: (_db, ctx, cmd, data) => { this.authorized(ctx, cmd.objectId, true); return data; },
    };
    return executeSessionCommand(this.db, sessionId, locationId, input, definition, options);
  }
  async importLinked(sessionId: string, locationId: string, input: unknown, targetKind: string,
    validate: CommandDefinition['validate'],
    capture: (ctx: CommandContext, command: Command) => { bytes: Buffer; provenance: Data },
    bind: (ctx: CommandContext, command: Command, provenance: Data) => void,
    cancellation: Readonly<{ signal: AbortSignal; deadline: number }>, options?: Options) {
    const command = parseCommand(input);
    if (command.type !== 'media.inbox.photo.import' || command.expectedVersion !== 0 ||
        !uuid.test(command.objectId) || !this.targets.get(targetKind)?.importOnly || !validate(command.payload)) return fail('VALIDATION_ERROR');
    const checkLive = () => {
      if (cancellation.signal.aborted || Date.now() >= cancellation.deadline) fail('TEMPORARILY_BUSY');
    };
    checkLive();
    const original = withSessionAccess(this.db, sessionId, locationId, ctx => capture(ctx, command));
    const image = await normalizeImage(original.bytes);
    checkLive();
    return executeSessionCommand(this.db, sessionId, locationId, command, {
      type: command.type, validate,
      authorize: (_db, ctx, cmd) => {
        checkLive();
        const current = capture(ctx, cmd);
        if (JSON.stringify(current.provenance) !== JSON.stringify(original.provenance) || !current.bytes.equals(original.bytes)) return fail('NOT_FOUND');
        const prior = this.row(ctx, cmd.objectId);
        if (prior && prior.actor_id !== ctx.actorId) fail('FORBIDDEN');
        return true;
      },
      read: (_db, ctx, cmd) => this.snapshot(ctx, cmd.objectId),
      apply: (_db, ctx, cmd, current) => {
        checkLive();
        if (current) fail('VALIDATION_ERROR');
        if (this.reservedBytes(ctx.tenantId) + image.bytes.length > MEDIA_LIMITS.reservedBytesPerTenant) fail('TEMPORARILY_BUSY');
        const now = Date.now();
        this.db.prepare(`INSERT INTO media_uploads
          (tenant_id,location_id,id,actor_id,target_kind,target_id,source_bytes,source_hash,complete_command_id,state,version,created_at,expires_at,body,body_hash,width,height)
          VALUES (?,?,?,?,?,?,?,?,?,'linked',1,?,?,?,?,?,?)`).run(ctx.tenantId, ctx.locationId, cmd.objectId, ctx.actorId,
          targetKind, cmd.objectId, original.bytes.length, digest(original.bytes), cmd.commandId, now, now,
          image.bytes, image.hash, image.width, image.height);
        bind(ctx, cmd, original.provenance);
      },
      project: (_db, ctx, cmd, data) => {
        checkLive();
        const row = this.authorized(ctx, cmd.objectId, true);
        if (row.target_kind !== targetKind) fail('VALIDATION_ERROR');
        this.checkedBytes(row);
        return data;
      },
    }, options);
  }
  status(sessionId: string, locationId: string, id: string): Data {
    return withSessionAccess(this.db, sessionId, locationId, ctx => {
      const row = this.authorized(ctx, id, false);
      let availability = row.state === 'expired' || (row.state !== 'linked' && row.expires_at <= Date.now()) ? 'expired' : 'pending';
      if (availability !== 'expired' && (row.state === 'ready' || row.state === 'linked')) {
        try { this.checkedBytes(row); availability = 'available'; }
        catch (error) {
          if (!(error instanceof CommandError) || error.code !== 'INTERNAL_ERROR') throw error;
          availability = 'unavailable';
        }
      }
      // State/receipts are durable facts; current availability can change before housekeeping runs.
      return { ...metadata(row), availability, expiresAt: row.state === 'linked' ? null : row.expires_at };
    });
  }
  private checkedBytes(row: Row): Buffer {
    const data = this.db.prepare<[string, string], { body: Buffer | null }>('SELECT body FROM media_uploads WHERE tenant_id=? AND id=?').get(row.tenant_id, row.id);
    if (!data?.body || digest(data.body) !== row.body_hash || data.body.length !== row.bytes) return fail('INTERNAL_ERROR');
    return data.body;
  }
  // Internal composition for an authenticated domain command already inside the product transaction.
  readLinked(context: CommandContext, id: string, targetKind: string, targetId: string): CheckedImage {
    requireTransaction(this.db);
    return this.readImage(context, id, targetKind, targetId, true);
  }

  private readImage(context: CommandContext, id: string, targetKind: string, targetId: string, linkedOnly: boolean): CheckedImage {
    const row = this.authorized(context, id, false);
    if (row.target_kind !== targetKind || row.target_id !== targetId) return fail('FORBIDDEN');
    this.live(row);
    if (row.state !== 'linked' && (linkedOnly || row.state !== 'ready')) return fail('NOT_FOUND');
    return { bytes: this.checkedBytes(row), hash: row.body_hash!, width: row.width!, height: row.height!, mime: 'image/webp' };
  }

  read(sessionId: string, locationId: string, id: string, targetKind: string, targetId: string): CheckedImage {
    return withSessionAccess(this.db, sessionId, locationId, ctx => this.readImage(ctx, id, targetKind, targetId, false));
  }
}

// Trusted internal housekeeping only, no HTTP caller clock/tenant/parent claims. One link per upload;
// ready = creator-only staging, linked = protected business attachment, never eligible for this GC.
// Tombstone + receipts survive; a stale retry cannot recreate the deleted temporary bytes.
export function expireUnlinkedMedia(db: Database): number {
  return transaction(db, () => {
    const now = Date.now();
    const rows = db.prepare<[number], { tenant_id: string; id: string; state: string }>(
      "SELECT tenant_id,id,state FROM media_uploads WHERE state IN ('pending','ready') AND expires_at<=? ORDER BY expires_at LIMIT 100"
    ).all(now);
    for (const row of rows) {
      db.prepare('INSERT INTO media_expirations VALUES (?,?,?,?)').run(row.tenant_id, row.id, row.state, now);
      db.prepare("UPDATE media_uploads SET state='expired',version=version+1,body=NULL,body_hash=NULL,width=NULL,height=NULL WHERE tenant_id=? AND id=?")
        .run(row.tenant_id, row.id);
    }
    return rows.length;
  });
}
