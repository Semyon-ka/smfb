export default {
  version: 5,
  name: 'access',
  sql: `CREATE TABLE staff_accounts (
    tenant_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
    id TEXT NOT NULL,
    login TEXT NOT NULL CHECK (length(login) BETWEEN 3 AND 64 AND login=lower(trim(login))),
    password_hash TEXT NOT NULL,
    disabled INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0,1)),
    session_epoch INTEGER NOT NULL DEFAULT 0 CHECK (session_epoch>=0),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (tenant_id,id),
    UNIQUE (tenant_id,login)
  ) STRICT;
  CREATE TABLE staff_sessions (
    token_hash TEXT PRIMARY KEY CHECK (length(token_hash)=64),
    tenant_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    session_epoch INTEGER NOT NULL CHECK (session_epoch>=0),
    issued_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL CHECK (expires_at>issued_at),
    revoked_at INTEGER,
    FOREIGN KEY (tenant_id,account_id) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT
  ) STRICT;
  CREATE INDEX staff_sessions_account ON staff_sessions(tenant_id,account_id);
  CREATE TABLE login_limits (
    key_hash TEXT PRIMARY KEY CHECK (length(key_hash)=64),
    attempts INTEGER NOT NULL CHECK (attempts>0),
    expires_at INTEGER NOT NULL
  ) STRICT;`,
} as const;
