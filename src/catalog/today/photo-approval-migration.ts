import type { Migration } from '../../database/migrate.js';

export default {
  version: 73,
  name: 'today_photo_approvals',
  sql: `
CREATE TABLE today_photo_sources (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, site_id TEXT NOT NULL,
  profile TEXT NOT NULL CHECK(profile='standalone_smfb'), origin TEXT NOT NULL,
  offer_id TEXT NOT NULL, generation TEXT NOT NULL, revision TEXT NOT NULL,
  created_by TEXT NOT NULL, media_id TEXT, bound_by TEXT,
  CHECK ((media_id IS NULL) = (bound_by IS NULL)),
  UNIQUE(tenant_id,location_id,site_id,profile,origin,offer_id,generation,revision),
  FOREIGN KEY(tenant_id,location_id) REFERENCES locations(tenant_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,created_by) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,bound_by) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,media_id) REFERENCES media_uploads(tenant_id,id) ON DELETE RESTRICT
) STRICT;
CREATE TABLE today_photo_approvals (
  target_id TEXT PRIMARY KEY NOT NULL REFERENCES today_photo_sources(id) ON DELETE RESTRICT,
  tenant_id TEXT NOT NULL, private_hash TEXT NOT NULL CHECK(length(private_hash)=64),
  photo_url TEXT NOT NULL, approved_by TEXT NOT NULL, approved_at INTEGER NOT NULL,
  revoked_by TEXT, revoked_at INTEGER,
  CHECK ((revoked_by IS NULL) = (revoked_at IS NULL)),
  FOREIGN KEY(tenant_id,approved_by) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,revoked_by) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT
) STRICT;`,
} satisfies Migration;
