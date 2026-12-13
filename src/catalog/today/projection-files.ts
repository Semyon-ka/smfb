import { lstatSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { Database } from 'better-sqlite3';
import { openDatabase } from '../../database/open.mjs';

const suffixes = ['', '-wal', '-shm', '-journal'];
const fold = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
const fail = (): never => { throw new Error('TODAY_PROJECTION_DATABASE_REQUIRED'); };

function mainFile(db: Database): string {
  const files = db.pragma('database_list') as { name: string; file: string }[];
  return files.find(item => item.name === 'main')?.file || fail();
}

function fileSet(input: string) {
  const path = resolve(input);
  const known = lstatSync(path, { throwIfNoEntry: false });
  const canonical = known ? realpathSync.native(path) : join(realpathSync.native(dirname(path)), basename(path));
  const names = new Set([path, canonical].flatMap(root => suffixes.map(suffix => root + suffix)));
  const files = [...names].map(name => {
    const stat = statSync(name, { bigint: true, throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.ino === 0n)) return fail();
    if (!stat && lstatSync(name, { throwIfNoEntry: false })) return fail();
    return { stat, name: fold(stat ? realpathSync.native(name) : join(realpathSync.native(dirname(name)), basename(name))) };
  });
  return { path: canonical, known: !!known, files };
}

function distinctFiles(productPath: string, projectionPath: string) {
  const product = fileSet(productPath);
  const projection = fileSet(projectionPath);
  if (!product.known || product.files.some(a => projection.files.some(b => a.name === b.name ||
    (a.stat && b.stat && a.stat.dev === b.stat.dev && a.stat.ino === b.stat.ino)))) return fail();
  return { path: projection.path, initialize: !projection.known };
}

export function requireDistinctTodayPaths(product: string, projection: string): void {
  distinctFiles(product, projection);
}

export function openTodayProjectionFile(product: Database, path: string): Database {
  const resolved = distinctFiles(mainFile(product), path);
  return openDatabase(resolved.path, { initialize: resolved.initialize });
}

export function requireDistinctTodayFiles(product: Database, projection: Database): void {
  if (product === projection) return fail();
  distinctFiles(mainFile(product), mainFile(projection));
}
