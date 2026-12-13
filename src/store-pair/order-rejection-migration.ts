export default {
  version: 42,
  name: 'store_pair_order_rejections',
  sql: `CREATE TABLE store_pair_order_rejections (
    tenant_id TEXT NOT NULL,
    storefront_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    issuer TEXT NOT NULL,
    subject TEXT NOT NULL,
    intent_sha256 TEXT NOT NULL CHECK(length(intent_sha256)=64),
    PRIMARY KEY (tenant_id,storefront_id,request_id)
  ) WITHOUT ROWID, STRICT;
  CREATE TABLE store_pair_quote_history (
    tenant_id TEXT NOT NULL,
    storefront_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    quote_ref TEXT NOT NULL,
    issuer TEXT NOT NULL,
    subject TEXT NOT NULL,
    issued_at_ms INTEGER NOT NULL,
    quote_json TEXT NOT NULL CHECK(json_valid(quote_json)),
    PRIMARY KEY (tenant_id,storefront_id,request_id,quote_ref)
  ) WITHOUT ROWID, STRICT;
  CREATE TRIGGER store_pair_terminal_quote_fence BEFORE UPDATE ON store_pair_quotes
  WHEN EXISTS (SELECT 1 FROM store_pair_order_rejections r
    WHERE r.tenant_id=OLD.tenant_id AND r.storefront_id=OLD.storefront_id AND r.request_id=OLD.request_id)
  BEGIN SELECT RAISE(ABORT, 'STORE_PAIR_TERMINAL_CONFLICT'); END;
  CREATE TRIGGER store_pair_archive_quote BEFORE UPDATE OF quote_json ON store_pair_quotes
  WHEN json_extract(OLD.quote_json,'$.quoteRef') <> json_extract(NEW.quote_json,'$.quoteRef')
  BEGIN
    INSERT INTO store_pair_quote_history VALUES (OLD.tenant_id, OLD.storefront_id, OLD.request_id,
      json_extract(OLD.quote_json,'$.quoteRef'), OLD.issuer, OLD.subject, OLD.issued_at_ms, OLD.quote_json);
  END;
  CREATE TRIGGER store_pair_link_excludes_rejection BEFORE INSERT ON store_pair_order_links
  WHEN EXISTS (SELECT 1 FROM store_pair_order_rejections r
    WHERE r.tenant_id=NEW.tenant_id AND r.storefront_id=NEW.storefront_id AND r.request_id=NEW.request_id)
  BEGIN SELECT RAISE(ABORT, 'STORE_PAIR_TERMINAL_CONFLICT'); END;
  CREATE TRIGGER store_pair_rejection_excludes_link BEFORE INSERT ON store_pair_order_rejections
  WHEN EXISTS (SELECT 1 FROM store_pair_order_links l
    WHERE l.tenant_id=NEW.tenant_id AND l.storefront_id=NEW.storefront_id AND l.request_id=NEW.request_id)
  BEGIN SELECT RAISE(ABORT, 'STORE_PAIR_TERMINAL_CONFLICT'); END;`,
} as const;
