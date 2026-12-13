import type { Migration } from '../../database/migrate.js';

export default {
  version: 71,
  name: 'today_publication_state',
  sql: `CREATE TABLE today_publication_state (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL,
    site_id TEXT NOT NULL CHECK(length(trim(site_id)) > 0),
    profile TEXT NOT NULL CHECK(profile = 'standalone_smfb'),
    origin TEXT NOT NULL CHECK(origin GLOB 'https://?*'),
    publication_id TEXT NOT NULL CHECK(length(publication_id) = 36),
    generation TEXT NOT NULL CHECK(length(generation) > 0 AND generation NOT GLOB '*[^A-Za-z0-9._-]*'),
    version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9007199254740991),
    draft_json TEXT CHECK(draft_json IS NULL OR json_type(draft_json) = 'object'),
    live_json TEXT CHECK(live_json IS NULL OR json_type(live_json) = 'object'),
    CHECK(draft_json IS NOT NULL OR live_json IS NOT NULL),
    PRIMARY KEY (tenant_id,location_id,site_id,profile),
    UNIQUE (tenant_id,publication_id),
    FOREIGN KEY (tenant_id,location_id) REFERENCES locations(tenant_id,id) ON DELETE RESTRICT
  ) STRICT;
  CREATE TRIGGER today_publication_initial_version BEFORE INSERT ON today_publication_state
    WHEN NEW.version<>1 OR EXISTS(SELECT 1 FROM today_publication_state AS state
      WHERE state.tenant_id=NEW.tenant_id AND (state.publication_id=NEW.publication_id OR
        (state.location_id=NEW.location_id AND state.site_id=NEW.site_id AND state.profile=NEW.profile)))
    BEGIN SELECT RAISE(ABORT,'TODAY_PUBLICATION_INITIAL_STATE'); END;
  CREATE TRIGGER today_publication_version_guard BEFORE UPDATE ON today_publication_state
    WHEN NEW.tenant_id<>OLD.tenant_id OR NEW.location_id<>OLD.location_id OR NEW.site_id<>OLD.site_id OR
      NEW.profile<>OLD.profile OR NEW.origin<>OLD.origin OR NEW.publication_id<>OLD.publication_id OR
      NEW.generation<>OLD.generation OR NEW.version<>OLD.version+1
    BEGIN SELECT RAISE(ABORT,'TODAY_PUBLICATION_VERSION_GUARD'); END;
  CREATE TRIGGER today_publication_no_delete BEFORE DELETE ON today_publication_state
    BEGIN SELECT RAISE(ABORT,'TODAY_PUBLICATION_IDENTITY_IMMUTABLE'); END;`,
} satisfies Migration;
