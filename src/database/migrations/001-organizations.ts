export default {
  version: 1,
  name: 'organizations',
  sql: `CREATE TABLE organizations (
    id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(id)) BETWEEN 1 AND 128),
    name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 200)
  ) STRICT;`,
} as const;
