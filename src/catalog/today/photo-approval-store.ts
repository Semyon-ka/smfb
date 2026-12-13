import { randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import { requireTransaction } from '../../access/policy.js';
import { CommandError } from '../../platform/commands.js';
import type { TodayPhotoApproval, TodayPhotoApprovalRecord, TodayPhotoKey } from './photo-approval.js';

export const TODAY_PHOTO_TARGET = 'today-offer-photo';

type SourceRow = {
  id: string; tenant_id: string; location_id: string; site_id: string; profile: 'standalone_smfb';
  origin: string; offer_id: string; generation: string; revision: string; media_id: string | null;
};
type ApprovalRow = SourceRow & { private_hash: string; photo_url: string; approved_by: string; revoked_by: string | null };

const input = ({ scope, offerId, generation, revision }: TodayPhotoKey) => ({ ...scope, offerId, generation, revision });
const where = 's.tenant_id=@tenantId AND s.location_id=@locationId AND s.site_id=@siteId AND s.profile=@profile AND ' +
  's.origin=@origin AND s.offer_id=@offerId AND s.generation=@generation AND s.revision=@revision';
const changed = (count: number) => { if (count !== 1) throw new CommandError('INTERNAL_ERROR'); };

export function readTodayPhotoSource(db: Database, key: TodayPhotoKey) {
  return db.prepare<ReturnType<typeof input>, SourceRow>(`SELECT s.* FROM today_photo_sources s WHERE ${where}`).get(input(key));
}
export function readTodayPhotoTarget(db: Database, tenantId: string, id: string) {
  return db.prepare<[string, string], SourceRow>('SELECT * FROM today_photo_sources WHERE tenant_id=? AND id=?').get(tenantId, id);
}
export function ensureTodayPhotoSource(db: Database, key: TodayPhotoKey, actorId: string): string {
  requireTransaction(db);
  const old = readTodayPhotoSource(db, key);
  if (old) return old.id;
  const id = randomUUID();
  changed(db.prepare(`INSERT INTO today_photo_sources
    (id,tenant_id,location_id,site_id,profile,origin,offer_id,generation,revision,created_by)
    VALUES (@id,@tenantId,@locationId,@siteId,@profile,@origin,@offerId,@generation,@revision,@actorId)`)
    .run({ ...input(key), id, actorId }).changes);
  return id;
}
export function bindTodayPhotoSource(db: Database, target: SourceRow, mediaId: string, actorId: string) {
  requireTransaction(db);
  if (target.media_id !== null) throw new CommandError('FORBIDDEN');
  changed(db.prepare('UPDATE today_photo_sources SET media_id=?,bound_by=? WHERE id=? AND media_id IS NULL')
    .run(mediaId, actorId, target.id).changes);
}
export function readTodayPhotoApproval(db: Database, key: TodayPhotoKey): TodayPhotoApprovalRecord | null {
  const row = db.prepare<ReturnType<typeof input>, ApprovalRow>(`SELECT s.*,a.private_hash,a.photo_url,a.approved_by,a.revoked_by
    FROM today_photo_sources s JOIN today_photo_approvals a ON a.target_id=s.id AND a.tenant_id=s.tenant_id
    WHERE ${where}`).get(input(key));
  if (!row) return null;
  if (!row.media_id) throw new CommandError('INTERNAL_ERROR');
  const approval: TodayPhotoApproval = {
    ...key, source: { mediaId: row.media_id, targetKind: TODAY_PHOTO_TARGET, targetId: row.id, hash: row.private_hash },
    photoUrl: row.photo_url, approvedBy: row.approved_by,
  };
  return row.revoked_by === null ? { state: 'approved', approval } : { state: 'revoked', approval, revokedBy: row.revoked_by };
}
export function insertTodayPhotoApproval(db: Database, approval: TodayPhotoApproval): void {
  requireTransaction(db);
  const row = readTodayPhotoSource(db, approval);
  if (!row || row.media_id !== approval.source.mediaId || row.id !== approval.source.targetId ||
      approval.source.targetKind !== TODAY_PHOTO_TARGET) throw new CommandError('INTERNAL_ERROR');
  changed(db.prepare(`INSERT INTO today_photo_approvals(target_id,tenant_id,private_hash,photo_url,approved_by,approved_at)
    VALUES(?,?,?,?,?,?)`).run(row.id, row.tenant_id, approval.source.hash, approval.photoUrl, approval.approvedBy, Date.now()).changes);
}
export function revokeTodayPhotoApproval(db: Database, key: TodayPhotoKey, actorId: string): void {
  requireTransaction(db);
  const target = readTodayPhotoSource(db, key);
  if (!target) throw new CommandError('INTERNAL_ERROR');
  changed(db.prepare(`UPDATE today_photo_approvals SET revoked_by=?,revoked_at=?
    WHERE target_id=? AND tenant_id=? AND revoked_by IS NULL`).run(actorId, Date.now(), target.id, target.tenant_id).changes);
}
