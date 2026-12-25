// One-time importer: Oct 12 Postgres snapshot (as restored into the audit SQLite) -> Nerdscroll SQLite.
//
// bun run backend/scripts/import-postgres-snapshot.ts --source <audit sqlite> --audit <audit.json> \
//   --dump <nerdscroll.dump> --target <new sqlite> --manifest <out.json> [--backup-existing]
//
// Fails closed: any precondition or verification mismatch deletes <target>.tmp and leaves <target> untouched.
import { Database } from 'bun:sqlite';
import { copyFileSync, existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { parseArgs } from 'node:util';
import { applySchema } from '../src/utils/schema';
import { openDatabase, toIsoTimestamp } from '../src/utils/sqlite';

// FK order; the primary key orders rows for hashing.
export const TABLES = [
  { name: 'users', pk: 'id' },
  { name: 'user_profiles', pk: 'user_id' },
  { name: 'content_items', pk: 'id' },
  { name: 'content_features', pk: 'content_item_id' },
  { name: 'seed_collections', pk: 'id' },
  { name: 'seed_collection_items', pk: 'id' },
  { name: 'user_events', pk: 'id' },
  { name: 'recommendation_impressions', pk: 'id' },
  { name: 'sessions', pk: 'id' },
] as const;

type ColumnType = 'text' | 'integer' | 'bigint' | 'real' | 'boolean' | 'jsonb' | 'timestamptz';
type Column = { name: string; type: ColumnType };
type StoredValue = string | number | null;
type StoredRow = Record<string, StoredValue>;

export interface ImportOptions {
  source: string;
  audit: string;
  dump: string;
  target: string;
  manifest: string;
  backupExisting?: boolean;
  now?: Date;
}

const SUPPORTED_TYPES: Record<string, ColumnType> = {
  text: 'text',
  integer: 'integer',
  bigint: 'bigint',
  real: 'real',
  boolean: 'boolean',
  jsonb: 'jsonb',
  'timestamp with time zone': 'timestamptz',
};

async function sha256File(path: string) {
  const hasher = new Bun.CryptoHasher('sha256');
  const reader = Bun.file(path).stream().getReader();
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    hasher.update(chunk.value);
  }
  return hasher.digest('hex');
}

function sha256Text(text: string) {
  return new Bun.CryptoHasher('sha256').update(text).digest('hex');
}

function utcStamp(date: Date) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

export function convertTimestamp(value: string) {
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(\+00(?::?00)?|Z)$/.exec(value);
  if (!match) {
    throw new Error(`Unsupported timestamptz value (must be UTC): ${value}`);
  }
  return `${match[1]}T${match[2]}.${(match[3] || '').padEnd(6, '0')}Z`;
}

export function convertJson(value: string) {
  let parsed: unknown = JSON.parse(value);
  // The Postgres app wrote JSON.stringify(x) into jsonb params, so most values are double-encoded.
  if (typeof parsed === 'string') {
    parsed = JSON.parse(parsed);
  }
  if (parsed === null || typeof parsed !== 'object') {
    throw new Error(`jsonb value did not decode to an object or array: ${value.slice(0, 80)}`);
  }
  return JSON.stringify(parsed);
}

function convertValue(value: unknown, column: Column): StoredValue {
  if (value === null || value === undefined) {
    return null;
  }
  const text = String(value);
  switch (column.type) {
    case 'text':
      return text;
    case 'integer':
    case 'bigint': {
      if (!/^-?\d+$/.test(text) || !Number.isSafeInteger(Number(text))) {
        throw new Error(`Invalid ${column.type} in ${column.name}: ${text}`);
      }
      return Number(text);
    }
    case 'real': {
      const number = Number(text);
      if (text.trim() === '' || !Number.isFinite(number)) {
        throw new Error(`Invalid real in ${column.name}: ${text}`);
      }
      return number;
    }
    case 'boolean':
      if (text === 'true') return 1;
      if (text === 'false') return 0;
      throw new Error(`Invalid boolean in ${column.name}: ${text}`);
    case 'jsonb':
      return convertJson(text);
    case 'timestamptz':
      return convertTimestamp(text);
  }
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((key) => [key, canonicalize((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
}

// Canonical form of a stored row: decoded JSON values, ISO timestamps, booleans as true/false.
function canonicalRow(row: StoredRow, columns: Column[]) {
  const out: Record<string, unknown> = {};
  for (const column of columns) {
    const value = row[column.name];
    if (value === null || value === undefined) {
      out[column.name] = null;
    } else if (column.type === 'jsonb') {
      out[column.name] = JSON.parse(String(value));
    } else if (column.type === 'boolean') {
      out[column.name] = value === 1;
    } else {
      out[column.name] = value;
    }
  }
  return JSON.stringify(canonicalize(out));
}

export function hashRows(rows: StoredRow[], columns: Column[], pk: string) {
  const sorted = [...rows].sort((a, b) => (String(a[pk]) < String(b[pk]) ? -1 : String(a[pk]) > String(b[pk]) ? 1 : 0));
  return sha256Text(sorted.map((row) => canonicalRow(row, columns)).join('\n'));
}

function loadAudit(path: string) {
  const audit = JSON.parse(readFileSync(path, 'utf8'));
  const database = (audit.databases || []).find((entry: { name: string }) => entry.name === 'nerdscroll');
  if (!database) {
    throw new Error('audit.json has no nerdscroll database');
  }
  const tables = new Map<string, { rows: number; columns: Column[] }>();
  for (const table of database.tables) {
    if (table.schema !== 'public') continue;
    const columns = [...table.columns]
      .sort((a, b) => a.ordinal_position - b.ordinal_position)
      .map((column) => {
        const type = SUPPORTED_TYPES[column.data_type];
        if (!type) {
          throw new Error(`Unsupported column type ${column.data_type} on ${table.name}.${column.column_name}`);
        }
        return { name: column.column_name as string, type };
      });
    tables.set(table.name, { rows: table.rows, columns });
  }
  return { audit, tables };
}

export async function runImport(options: ImportOptions) {
  const startedAt = new Date();
  const importTime = options.now || startedAt;
  const importIso = toIsoTimestamp(importTime);
  const tmpPath = `${options.target}.tmp`;

  // --- Preconditions -------------------------------------------------------
  const { audit, tables: auditTables } = loadAudit(options.audit);
  const dumpName = basename(options.dump);
  const expectedDumpHash = (audit.files || []).find((file: { name: string }) => file.name === dumpName)?.sha256;
  if (!expectedDumpHash) {
    throw new Error(`audit.json has no sha256 for ${dumpName}`);
  }
  const dumpHash = await sha256File(options.dump);
  if (dumpHash !== expectedDumpHash) {
    throw new Error(`Dump sha256 mismatch: ${dumpHash} != audit ${expectedDumpHash}`);
  }

  for (const table of TABLES) {
    if (!auditTables.has(table.name)) {
      throw new Error(`audit.json is missing table ${table.name}`);
    }
  }

  if (existsSync(tmpPath)) {
    throw new Error(`Refusing to run: stale ${tmpPath} exists`);
  }
  let backupPath: string | null = null;
  if (existsSync(options.target)) {
    if (!options.backupExisting) {
      throw new Error(`Refusing to overwrite existing target ${options.target} (pass --backup-existing)`);
    }
    backupPath = `${options.target}.bak-${utcStamp(startedAt)}`;
    copyFileSync(options.target, backupPath);
  }

  const source = new Database(options.source, { readonly: true });
  const sourceRows = new Map<string, unknown[]>();
  try {
    for (const table of TABLES) {
      const rows = source.query(`select * from "nerdscroll.public.${table.name}"`).all();
      const expected = auditTables.get(table.name)!.rows;
      if (rows.length !== expected) {
        throw new Error(`Source row count mismatch for ${table.name}: ${rows.length} != audit ${expected}`);
      }
      sourceRows.set(table.name, rows);
    }
  } finally {
    source.close();
  }

  // --- Build ---------------------------------------------------------------
  const tableReports: Record<string, unknown> = {};
  const skippedSessions: Array<{ idSha256: string; userId: string; expiresAt: string }> = [];
  let userVersion = 0;
  let target: Database | null = null;

  try {
    target = openDatabase(tmpPath);
    // The snapshot has v1 columns. The app migrates the file on its next start.
    applySchema(target, 1);
    const tmp = target;

    const converted = new Map<string, StoredRow[]>();
    for (const table of TABLES) {
      const columns = auditTables.get(table.name)!.columns;
      const targetColumns = (tmp.query(`pragma table_info("${table.name}")`).all() as Array<{ name: string }>)
        .map((column) => column.name);
      if (targetColumns.join(',') !== columns.map((column) => column.name).join(',')) {
        throw new Error(`Column mismatch for ${table.name}: target [${targetColumns}] vs audit [${columns.map((c) => c.name)}]`);
      }

      const rows: StoredRow[] = [];
      for (const raw of sourceRows.get(table.name)! as Record<string, unknown>[]) {
        const row: StoredRow = {};
        for (const column of columns) {
          row[column.name] = convertValue(raw[column.name], column);
        }
        if (table.name === 'sessions' && String(row.expires_at) <= importIso) {
          skippedSessions.push({
            // Session ids are bearer tokens; record a fingerprint, never the value.
            idSha256: sha256Text(String(row.id)),
            userId: String(row.user_id),
            expiresAt: String(row.expires_at),
          });
          continue;
        }
        rows.push(row);
      }
      converted.set(table.name, rows);
    }

    tmp.transaction(() => {
      for (const table of TABLES) {
        const columns = auditTables.get(table.name)!.columns;
        const insert = tmp.query(
          `insert into "${table.name}" (${columns.map((c) => `"${c.name}"`).join(', ')}) values (${columns.map(() => '?').join(', ')})`,
        );
        for (const row of converted.get(table.name)!) {
          insert.run(...columns.map((column) => row[column.name]));
        }
      }
    })();

    // --- Verify --------------------------------------------------------------
    for (const table of TABLES) {
      const columns = auditTables.get(table.name)!.columns;
      const expectedRows = converted.get(table.name)!;
      const sourceCount = sourceRows.get(table.name)!.length;
      const skipped = sourceCount - expectedRows.length;
      const targetRows = tmp.query(`select * from "${table.name}"`).all() as StoredRow[];
      if (targetRows.length !== sourceCount - skipped) {
        throw new Error(`Imported count mismatch for ${table.name}: ${targetRows.length} != ${sourceCount} - ${skipped}`);
      }
      const sourceHash = hashRows(expectedRows, columns, table.pk);
      const targetHash = hashRows(targetRows, columns, table.pk);
      if (sourceHash !== targetHash) {
        throw new Error(`Content hash mismatch for ${table.name}: ${sourceHash} != ${targetHash}`);
      }
      tableReports[table.name] = {
        sourceRows: sourceCount,
        skipped,
        imported: targetRows.length,
        sha256: targetHash,
      };
    }

    const integrity = tmp.query('pragma integrity_check').all() as Array<{ integrity_check: string }>;
    if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok') {
      throw new Error(`integrity_check failed: ${JSON.stringify(integrity)}`);
    }
    const fkViolations = tmp.query('pragma foreign_key_check').all();
    if (fkViolations.length > 0) {
      throw new Error(`foreign_key_check failed: ${JSON.stringify(fkViolations)}`);
    }
    userVersion = (tmp.query('pragma user_version').get() as { user_version: number }).user_version;

    // Fold the WAL back in so the renamed file is self-contained.
    tmp.run('pragma wal_checkpoint(TRUNCATE)');
    const { journal_mode: journalMode } = tmp.query('pragma journal_mode = DELETE').get() as { journal_mode: string };
    if (journalMode !== 'delete') {
      throw new Error(`Could not leave WAL mode (journal_mode=${journalMode})`);
    }
    tmp.close(true);
    target = null;
    if (existsSync(`${tmpPath}-wal`)) {
      throw new Error(`Unexpected ${tmpPath}-wal after checkpoint`);
    }
    // macOS SQLite can leave an unused -shm behind once the file is back in rollback-journal mode.
    rmSync(`${tmpPath}-shm`, { force: true });
  } catch (error) {
    target?.close();
    for (const suffix of ['', '-wal', '-shm']) {
      rmSync(`${tmpPath}${suffix}`, { force: true });
    }
    throw error;
  }

  // --- Commit --------------------------------------------------------------
  renameSync(tmpPath, options.target);

  // Re-read the committed file to confirm the rename carried the verified content.
  const committed = new Database(options.target, { readonly: true });
  try {
    for (const table of TABLES) {
      const columns = auditTables.get(table.name)!.columns;
      const rows = committed.query(`select * from "${table.name}"`).all() as StoredRow[];
      const expected = (tableReports[table.name] as { sha256: string }).sha256;
      if (hashRows(rows, columns, table.pk) !== expected) {
        throw new Error(`Committed target hash mismatch for ${table.name}`);
      }
    }
  } finally {
    committed.close();
  }

  const manifest = {
    importer: 'backend/scripts/import-postgres-snapshot.ts',
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    importTime: importIso,
    source: {
      sqlite: { path: options.source, bytes: statSync(options.source).size, sha256: await sha256File(options.source) },
      audit: { path: options.audit, sha256: await sha256File(options.audit), snapshotDate: audit.snapshot_date },
      dump: { path: options.dump, sha256: dumpHash, auditSha256: expectedDumpHash },
    },
    target: {
      path: options.target,
      bytes: statSync(options.target).size,
      sha256: await sha256File(options.target),
      userVersion,
      backupOfExisting: backupPath,
    },
    totals: {
      sourceRows: Object.values(tableReports).reduce((sum: number, t: any) => sum + t.sourceRows, 0),
      imported: Object.values(tableReports).reduce((sum: number, t: any) => sum + t.imported, 0),
      skipped: skippedSessions.length,
    },
    tables: tableReports,
    skippedExpiredSessions: skippedSessions,
    checks: { integrityCheck: 'ok', foreignKeyViolations: 0 },
  };
  writeFileSync(options.manifest, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

if (import.meta.main) {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      source: { type: 'string' },
      audit: { type: 'string' },
      dump: { type: 'string' },
      target: { type: 'string' },
      manifest: { type: 'string' },
      'backup-existing': { type: 'boolean', default: false },
    },
  });
  for (const key of ['source', 'audit', 'dump', 'target', 'manifest'] as const) {
    if (!values[key]) {
      console.error(`Missing --${key}`);
      process.exit(2);
    }
  }

  try {
    const manifest = await runImport({
      source: values.source!,
      audit: values.audit!,
      dump: values.dump!,
      target: values.target!,
      manifest: values.manifest!,
      backupExisting: values['backup-existing'],
    });
    console.log(`Imported ${manifest.totals.imported} rows (${manifest.totals.skipped} expired sessions skipped) into ${values.target}`);
    console.log(`Manifest: ${values.manifest}`);
  } catch (error) {
    console.error(`Import failed: ${(error as Error).message}`);
    process.exit(1);
  }
}
