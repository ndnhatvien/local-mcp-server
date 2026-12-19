import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { stat } from 'node:fs/promises';
import { errorResponse, jsonResponse } from '../safety.js';
import { ToolError } from '../errors.js';
import type { ToolContext } from '../context.js';
import { createSecretRedactor } from '../output-shaping.js';

interface SqliteStatement {
  all(...params: unknown[]): Array<Record<string, unknown>>;
}

interface SqliteDatabase {
  prepare(sql: string): SqliteStatement;
  close(): void;
}

type DatabaseSyncCtor = new (location: string, options?: { readOnly?: boolean; open?: boolean }) => SqliteDatabase;

async function loadDatabaseSync(): Promise<DatabaseSyncCtor> {
  try {
    // Dynamic import keeps Node 20 compatibility (node:sqlite was introduced in Node 22.5)
    const mod = (await import('node:sqlite' as string)) as { DatabaseSync?: DatabaseSyncCtor };
    if (!mod.DatabaseSync) throw new Error('DatabaseSync not exported');
    return mod.DatabaseSync;
  } catch {
    throw new ToolError(
      'UNSUPPORTED_ON_PLATFORM',
      `SQLite inspection requires Node.js >= 22.5 (built-in node:sqlite); current runtime is ${process.version}.`
    );
  }
}

/** Strip leading whitespace and SQL comments (`-- ...` and `/* ... *\/`). */
function stripLeadingSqlComments(sql: string): string {
  let s = sql;
  while (true) {
    s = s.trimStart();
    if (s.startsWith('--')) {
      const nl = s.indexOf('\n');
      s = nl === -1 ? '' : s.slice(nl + 1);
      continue;
    }
    if (s.startsWith('/*')) {
      const end = s.indexOf('*/');
      if (end === -1) throw new ToolError('INVALID_ARGUMENT', 'Unterminated SQL block comment.');
      s = s.slice(end + 2);
      continue;
    }
    break;
  }
  return s;
}

/**
 * Validate that a SQL string is a single read-only query (SELECT, WITH, EXPLAIN, PRAGMA read, or VALUES).
 */
export function assertReadOnlySql(sql: string): string {
  const cleaned = stripLeadingSqlComments(sql).trim();
  if (!cleaned) {
    throw new ToolError('INVALID_ARGUMENT', 'SQL query must not be empty.');
  }

  // Strip a single optional trailing semicolon; reject multiple statements
  const withoutTrailingSemi = cleaned.replace(/;+\s*$/, '');
  // Reject unquoted semicolons inside the statement
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < withoutTrailingSemi.length; i++) {
    const ch = withoutTrailingSemi[i];
    if (ch === "'" && !inDouble) {
      if (inSingle && withoutTrailingSemi[i + 1] === "'") i++;
      else inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      if (inDouble && withoutTrailingSemi[i + 1] === '"') i++;
      else inDouble = !inDouble;
    } else if (ch === ';' && !inSingle && !inDouble) {
      throw new ToolError('INVALID_ARGUMENT', 'Only a single read-only SQL statement is allowed per query.');
    }
  }

  const firstWord = /^([A-Za-z]+)/.exec(withoutTrailingSemi)?.[1]?.toUpperCase();
  if (!firstWord || !['SELECT', 'WITH', 'EXPLAIN', 'PRAGMA', 'VALUES'].includes(firstWord)) {
    throw new ToolError(
      'INVALID_ARGUMENT',
      `Only read-only SQL queries (SELECT, WITH, EXPLAIN, PRAGMA, VALUES) are allowed; got '${firstWord ?? 'unknown'}'.`
    );
  }
  if (firstWord === 'PRAGMA' && withoutTrailingSemi.includes('=')) {
    throw new ToolError('INVALID_ARGUMENT', 'Mutating PRAGMA assignments are not allowed in sqlite_query.');
  }

  return withoutTrailingSemi;
}

function serializeValue(val: unknown): unknown {
  if (typeof val === 'bigint') return val.toString();
  if (val instanceof Uint8Array || Buffer.isBuffer(val)) {
    return `<Buffer ${val.byteLength} bytes>`;
  }
  return val;
}

export function registerSqliteTools(server: McpServer, ctx: ToolContext): void {
  const { resolveExistingPath } = ctx.sandbox;

  // ─── sqlite_schema ───────────────────────────────────────
  server.tool(
    'sqlite_schema',
    'Inspect the schema (tables, columns, views, indexes, triggers) of a local SQLite database file opened strictly read-only.',
    {
      path: z.string().describe('Absolute path to the SQLite database file'),
    },
    {
      title: 'SQLite Schema (Read-Only)',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async ({ path: dbPath }) => {
      try {
        const resolved = await resolveExistingPath(dbPath);
        const info = await stat(resolved);
        if (info.isDirectory()) {
          throw new ToolError('INVALID_ARGUMENT', `${resolved} is a directory, not a SQLite file.`);
        }
        const DatabaseSync = await loadDatabaseSync();
        const db = new DatabaseSync(resolved, { readOnly: true });
        try {
          const objects = db
            .prepare(
              `SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`
            )
            .all();

          const tables = objects
            .filter((o) => o.type === 'table')
            .map((t) => {
              const tableName = String(t.name);
              const safeIdent = tableName.replace(/"/g, '""');
              const columns = db.prepare(`PRAGMA table_info("${safeIdent}")`).all().map((c) => ({
                name: c.name,
                type: c.type,
                notNull: Boolean(c.notnull),
                primaryKey: Boolean(c.pk),
                defaultValue: c.dflt_value,
              }));
              return { name: tableName, columns, sql: t.sql };
            });

          const views = objects.filter((o) => o.type === 'view').map((v) => ({ name: v.name, sql: v.sql }));
          const indexes = objects
            .filter((o) => o.type === 'index')
            .map((i) => ({ name: i.name, table: i.tbl_name, sql: i.sql }));
          const triggers = objects
            .filter((o) => o.type === 'trigger')
            .map((tr) => ({ name: tr.name, table: tr.tbl_name, sql: tr.sql }));

          return jsonResponse({ path: resolved, tables, views, indexes, triggers });
        } finally {
          db.close();
        }
      } catch (err) {
        return errorResponse(err, ctx.redactor);
      }
    }
  );

  // ─── sqlite_query ────────────────────────────────────────
  server.tool(
    'sqlite_query',
    'Execute a single read-only SQL query (SELECT, WITH, EXPLAIN, PRAGMA read, VALUES) against a local SQLite database file (capped at max_rows, default 100).',
    {
      path: z.string().describe('Absolute path to the SQLite database file'),
      sql: z.string().describe('Read-only SQL statement (SELECT, WITH, EXPLAIN, PRAGMA, or VALUES)'),
      max_rows: z.number().int().min(1).max(500).optional().default(100).describe('Maximum rows to return (default 100, max 500)'),
    },
    {
      title: 'SQLite Query (Read-Only)',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async ({ path: dbPath, sql, max_rows }) => {
      try {
        const resolved = await resolveExistingPath(dbPath);
        const info = await stat(resolved);
        if (info.isDirectory()) {
          throw new ToolError('INVALID_ARGUMENT', `${resolved} is a directory, not a SQLite file.`);
        }
        const safeSql = assertReadOnlySql(sql);
        const DatabaseSync = await loadDatabaseSync();
        const db = new DatabaseSync(resolved, { readOnly: true });
        try {
          const allRows = db.prepare(safeSql).all();
          const truncated = allRows.length > max_rows;
          const redactor =
            ctx.redactor ??
            createSecretRedactor({
              enabled: ctx.config.redactSecrets ?? true,
              explicitSecrets: [ctx.config.apiKey, ctx.config.urlApiKey],
            });
          const rows = allRows.slice(0, max_rows).map((row) => {
            const out: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(row)) {
              const serialized = serializeValue(v);
              out[k] = typeof serialized === 'string' ? redactor.redact(serialized) : serialized;
            }
            return out;
          });
          const columns = rows.length ? Object.keys(rows[0]!) : [];
          return jsonResponse({
            path: resolved,
            columns,
            count: rows.length,
            totalRows: allRows.length,
            truncated,
            rows,
          });
        } finally {
          db.close();
        }
      } catch (err) {
        return errorResponse(err, ctx.redactor);
      }
    }
  );
}
