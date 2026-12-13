export default {
  version: 41,
  name: 'store_pair_service_proofs',
  sql: `CREATE TABLE store_pair_service_proofs (
    issuer TEXT NOT NULL,
    jti TEXT NOT NULL CHECK(length(jti)=36 AND jti=lower(jti)),
    PRIMARY KEY (issuer,jti)
  ) WITHOUT ROWID, STRICT;
  CREATE TABLE store_pair_restore_quarantine (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1)
  ) STRICT;
  CREATE TRIGGER store_pair_keep_restore_quarantine BEFORE DELETE ON store_pair_restore_quarantine
  BEGIN SELECT RAISE(ABORT,'STORE_PAIR_RESTORE_QUARANTINE'); END;
  CREATE TABLE store_pair_revocations (
    revocation_id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    storefront_id TEXT NOT NULL,
    issuer TEXT NOT NULL,
    session_id TEXT NOT NULL,
    epoch INTEGER NOT NULL CHECK(epoch=1)
  ) WITHOUT ROWID, STRICT;
  CREATE INDEX store_pair_revoked_session ON store_pair_revocations (tenant_id,storefront_id,session_id,epoch);
  CREATE TABLE store_pair_quotes (
    tenant_id TEXT NOT NULL,
    storefront_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    issuer TEXT NOT NULL,
    subject TEXT NOT NULL,
    intent_sha256 TEXT NOT NULL CHECK(length(intent_sha256)=64),
    issued_at_ms INTEGER NOT NULL,
    quote_json TEXT NOT NULL CHECK(json_valid(quote_json)),
    PRIMARY KEY (tenant_id,storefront_id,request_id)
  ) WITHOUT ROWID, STRICT;
  CREATE TABLE store_pair_order_links (
    tenant_id TEXT NOT NULL,
    storefront_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    issuer TEXT NOT NULL,
    subject TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('accepted','cancelled')),
    business_order_id TEXT,
    receipt_id TEXT NOT NULL UNIQUE,
    consent_ref TEXT UNIQUE,
    intent_sha256 TEXT,
    consent_json TEXT CHECK(consent_json IS NULL OR json_valid(consent_json)),
    quote_json TEXT CHECK(quote_json IS NULL OR json_valid(quote_json)),
    PRIMARY KEY (tenant_id,storefront_id,request_id),
    UNIQUE (tenant_id,business_order_id),
    FOREIGN KEY (tenant_id,business_order_id) REFERENCES orders(tenant_id,id),
    CHECK((state='accepted' AND business_order_id IS NOT NULL AND consent_ref IS NOT NULL AND intent_sha256 IS NOT NULL
      AND consent_json IS NOT NULL AND quote_json IS NOT NULL) OR
      (state='cancelled' AND business_order_id IS NULL AND consent_ref IS NULL AND intent_sha256 IS NULL
      AND consent_json IS NULL AND quote_json IS NULL))
  ) WITHOUT ROWID, STRICT;
  CREATE TABLE store_pair_members (
    tenant_id TEXT NOT NULL REFERENCES organizations(id),
    member_id TEXT NOT NULL,
    enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
    PRIMARY KEY (tenant_id,member_id)
  ) WITHOUT ROWID, STRICT;
  CREATE TABLE store_pair_member_invites (
    proof_sha256 TEXT PRIMARY KEY CHECK(length(proof_sha256)=64),
    tenant_id TEXT NOT NULL,
    storefront_id TEXT NOT NULL,
    customer_issuer TEXT NOT NULL,
    customer_subject TEXT NOT NULL,
    member_id TEXT NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    FOREIGN KEY (tenant_id,member_id) REFERENCES store_pair_members(tenant_id,member_id)
  ) WITHOUT ROWID, STRICT;
  CREATE TABLE store_pair_member_links (
    tenant_id TEXT NOT NULL,
    customer_issuer TEXT NOT NULL,
    customer_subject TEXT NOT NULL,
    member_id TEXT NOT NULL,
    proof_sha256 TEXT NOT NULL UNIQUE REFERENCES store_pair_member_invites(proof_sha256),
    receipt_id TEXT NOT NULL UNIQUE,
    PRIMARY KEY (tenant_id,customer_issuer,customer_subject),
    UNIQUE (tenant_id,customer_issuer,member_id),
    FOREIGN KEY (tenant_id,member_id) REFERENCES store_pair_members(tenant_id,member_id)
  ) WITHOUT ROWID, STRICT;`,
} as const;
