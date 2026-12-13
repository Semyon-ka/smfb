export default {
  version: 40,
  name: 'recipient_recovery_authorization',
  sql: `CREATE TABLE recipient_recovery_authorization (
    generation INTEGER PRIMARY KEY CHECK(generation>0),
    attempt_id TEXT NOT NULL UNIQUE CHECK(length(attempt_id)=36),
    proof_sha256 TEXT CHECK(length(proof_sha256)=64 AND proof_sha256 NOT GLOB '*[^0-9a-f]*'),
    cutoffs_sha256 TEXT CHECK(length(cutoffs_sha256)=64 AND cutoffs_sha256 NOT GLOB '*[^0-9a-f]*'),
    CHECK((proof_sha256 IS NULL) = (cutoffs_sha256 IS NULL))
  ) STRICT;
  CREATE TRIGGER recipient_recovery_insert_pending BEFORE INSERT ON recipient_recovery_authorization
  WHEN NEW.proof_sha256 IS NOT NULL OR NEW.cutoffs_sha256 IS NOT NULL OR EXISTS (
    SELECT 1 FROM recipient_recovery_authorization WHERE generation=NEW.generation OR attempt_id=NEW.attempt_id
  ) BEGIN SELECT RAISE(ABORT,'RECOVERY_ATTEMPT_MUST_BE_NEW'); END;
  CREATE TRIGGER recipient_recovery_seal_once BEFORE UPDATE ON recipient_recovery_authorization
  WHEN OLD.proof_sha256 IS NOT NULL OR NEW.proof_sha256 IS NULL OR NEW.cutoffs_sha256 IS NULL
    OR OLD.generation<>NEW.generation OR OLD.attempt_id<>NEW.attempt_id
    OR OLD.generation<>(SELECT max(generation) FROM recipient_recovery_authorization)
  BEGIN SELECT RAISE(ABORT,'RECOVERY_ATTEMPT_SEAL_IMMUTABLE'); END;
  CREATE TRIGGER recipient_recovery_preserve_attempt BEFORE DELETE ON recipient_recovery_authorization
  BEGIN SELECT RAISE(ABORT,'RECOVERY_ATTEMPT_DELETE_FORBIDDEN'); END;`,
} as const;
