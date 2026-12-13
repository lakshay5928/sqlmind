import type { ParsedTable } from "./schema-parser";

export type SensitivityLevel = "none" | "medium" | "high" | "critical";

export interface Sensitivity {
  level: SensitivityLevel;
  operations: string[];
  reasons: string[];
  /** SELECT that shows exactly which rows a DELETE/UPDATE would touch */
  previewSQL?: string;
  countSQL?: string;
  checklist: string[];
  blockedByRole: boolean;
  roleMessage?: string;
}

const LEVEL_RANK: Record<SensitivityLevel, number> = { none: 0, medium: 1, high: 2, critical: 3 };
const maxLevel = (a: SensitivityLevel, b: SensitivityLevel) => (LEVEL_RANK[a] >= LEVEL_RANK[b] ? a : b);

/** Removes comments and string literals so keywords inside text are never mistaken for SQL. */
export function stripSQL(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n]*/g, " ")
    .replace(/'(?:[^']|'')*'/g, "''");
}

/** Structural / permission / file-level commands: only the Admin role may run these. */
const PRIVILEGED = ["DROP", "TRUNCATE", "ALTER", "CREATE", "GRANT", "REVOKE", "COPY", "LOAD", "FILE WRITE", "SELECT INTO", "OTHER"];
/** Statements that only read data or control a transaction. Anything else is treated as a privileged command. */
const READ_OK = new Set(["SELECT", "SHOW", "DESCRIBE", "DESC", "VALUES", "TABLE", "BEGIN", "START", "COMMIT", "ROLLBACK", "SAVEPOINT", "END", ""]);

export type RoleId = "admin" | "developer" | "end_user";
/** Least privilege: anything that is not a known role is treated as End User. */
export function normalizeRole(role?: string): RoleId {
  return role === "admin" || role === "developer" || role === "end_user" ? role : "end_user";
}

export const ROLE_SUMMARY: Record<RoleId, string> = {
  admin: "Admin — every operation is allowed (dangerous ones are still flagged)",
  developer: "Developer — SELECT, INSERT, UPDATE, DELETE with a WHERE; no DROP/ALTER/TRUNCATE/CREATE/GRANT",
  end_user: "End User — read-only: SELECT queries only",
};

export function analyzeSensitivity(sql: string, roleInput: string): Sensitivity {
  const role = normalizeRole(roleInput);
  const clean = stripSQL(sql);
  let massChange = false;
  const statements = clean.split(";").map(s => s.trim()).filter(Boolean);
  const operations = new Set<string>();
  const reasons: string[] = [];
  let level = "none" as SensitivityLevel;
  let preview: { previewSQL: string; countSQL: string } | undefined;

  const raiseTo = (l: SensitivityLevel, reason: string) => { level = maxLevel(level, l); reasons.push(reason); };

  statements.forEach((rawStmt, idx) => {
    let stmt = rawStmt;
    let first = (stmt.match(/^\(?\s*(\w+)/)?.[1] || "").toUpperCase();
    if (first === "WITH") {
      const dml = stmt.match(/\b(INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b/i)?.[1]?.toUpperCase().split(/\s+/)[0];
      first = dml || "SELECT";
    }
    // EXPLAIN ANALYZE really executes the statement it wraps, so judge the inner statement
    if (first === "EXPLAIN") {
      const analyze = /^\(?\s*EXPLAIN\b[^;]{0,80}?\bANALY[SZ]E\b/i.test(stmt);
      const inner = stmt.replace(/^\(?\s*EXPLAIN\b\s*(?:\([^)]*\)|\b(?:ANALY[SZ]E|VERBOSE)\b\s*)*/i, "").trim();
      if (analyze && inner) { stmt = inner; first = (stmt.match(/^\(?\s*(\w+)/)?.[1] || "").toUpperCase(); } else first = "SELECT";
    }
    if (first === "PRAGMA") first = /[=(]/.test(stmt) ? "PRAGMA_WRITE" : "SELECT";
    if (first === "REPLACE" || first === "MERGE") first = "INSERT";
    const hasWhere = /\bWHERE\b/i.test(stmt);
    const trivialWhere = /\bWHERE\s+(1\s*=\s*1|TRUE)\s*(;|$)/i.test(stmt);

    if (first === "DROP") { operations.add("DROP"); raiseTo("critical", "DROP permanently removes a table/database and all its data."); }
    else if (first === "TRUNCATE") { operations.add("TRUNCATE"); raiseTo("critical", "TRUNCATE empties the whole table instantly (usually cannot be rolled back)."); }
    else if (first === "ALTER") { operations.add("ALTER"); raiseTo("high", "ALTER changes the table structure — can break existing queries and applications."); }
    else if (first === "GRANT" || first === "REVOKE") { operations.add(first); raiseTo("high", `${first} changes database permissions.`); }
    else if (first === "CREATE") { operations.add("CREATE"); raiseTo("medium", "CREATE adds new database objects."); }
    else if (first === "DELETE") {
      operations.add("DELETE");
      if (!hasWhere || trivialWhere) { massChange = true; raiseTo("critical", "DELETE without a real WHERE condition removes ALL rows."); }
      else raiseTo("high", "DELETE permanently removes the matching rows.");
      if (!preview && statements.length === 1) preview = buildPreview(stmt);
    } else if (first === "UPDATE") {
      operations.add("UPDATE");
      if (!hasWhere || trivialWhere) { massChange = true; raiseTo("critical", "UPDATE without a real WHERE condition changes ALL rows."); }
      else raiseTo("high", "UPDATE overwrites existing data in the matching rows.");
      if (!preview && statements.length === 1) preview = buildPreview(stmt);
    } else if (first === "INSERT") { operations.add("INSERT"); raiseTo("medium", "INSERT adds new rows to the table."); }
    else if (first === "COPY" || first === "LOAD") { operations.add(first); raiseTo("high", `${first} moves data between the database and files on the server.`); }
    else if (first === "SELECT" && /\bINTO\s+(OUTFILE|DUMPFILE)\b/i.test(stmt)) { operations.add("FILE WRITE"); raiseTo("high", "SELECT ... INTO OUTFILE writes a file on the database server."); }
    else if (first === "SELECT" && /^\s*\(?\s*SELECT\b[\s\S]*?\bINTO\s+(?:TEMP(?:ORARY)?\s+|TABLE\s+)?[A-Za-z_]/i.test(stmt)) { operations.add("SELECT INTO"); raiseTo("medium", "SELECT ... INTO creates a new table."); }
    else if (first === "EXEC" || first === "EXECUTE" || first === "CALL") { operations.add("EXECUTE"); raiseTo("high", "Stored procedure call — its effect is not visible here."); }
    else if (!READ_OK.has(first)) { operations.add("OTHER"); raiseTo("high", `${first === "PRAGMA_WRITE" ? "PRAGMA with a value" : first} is not a plain read statement — it can change settings, permissions or data.`); }
    void idx;
  });

  if (statements.length > 1) raiseTo(level === "critical" ? "critical" : "high", `${statements.length} statements in one input — run them one by one (a hidden "; DROP ..." is a classic injection pattern).`);

  const ops = Array.from(operations);
  const ddlOps = ops.filter(o => PRIVILEGED.includes(o));
  const writeOps = ops.length > 0;
  let blockedByRole = false;
  let roleMessage: string | undefined;
  if (role === "end_user" && writeOps) {
    blockedByRole = true;
    roleMessage = `The End User role is read-only: ${ops.join(", ")} is not allowed. Only SELECT can be used.`;
  } else if (role === "developer" && ddlOps.length > 0) {
    blockedByRole = true;
    roleMessage = `The Developer role cannot run structural or permission commands (${ddlOps.join(", ")}). Switch to Admin if this is intended.`;
  } else if (role === "developer" && massChange) {
    blockedByRole = true;
    roleMessage = "The Developer role cannot run UPDATE/DELETE without a real WHERE condition (it would change every row). Add a WHERE clause or switch to Admin.";
  }

  const checklist: string[] = [];
  if (level !== "none") {
    if (preview) checklist.push("Run the preview SELECT first and confirm the rows (and count) are exactly what you expect.");
    checklist.push("Take a backup or test on a copy of the data before running on the real database.");
    if (ops.some(o => ["DELETE", "UPDATE", "INSERT", "TRUNCATE", "ALTER", "DROP"].includes(o))) {
      checklist.push("Run inside a transaction (BEGIN … then COMMIT only after checking, otherwise ROLLBACK).");
    }
    if (level === "critical") checklist.push("Do NOT run this on a production database without approval.");
  }

  return { level, operations: ops, reasons, previewSQL: preview?.previewSQL, countSQL: preview?.countSQL, checklist, blockedByRole, roleMessage };
}

function buildPreview(stmt: string): { previewSQL: string; countSQL: string } | undefined {
  const t = stmt.trim().replace(/;$/, "");
  if (/\b(USING|JOIN|RETURNING)\b/i.test(t) && !/\bRETURNING\b/i.test(t)) return undefined;
  const noRet = t.replace(/\s+RETURNING\s+[\s\S]*$/i, "");
  const del = noRet.match(/^DELETE\s+FROM\s+(\S+)(?:\s+(?:AS\s+)?(?!WHERE\b)(\w+))?\s+WHERE\s+([\s\S]+)$/i);
  if (del) {
    const from = `${del[1]}${del[2] ? " " + del[2] : ""}`;
    return { previewSQL: `SELECT *\nFROM ${from}\nWHERE ${del[3].trim()};`, countSQL: `SELECT COUNT(*) AS rows_affected\nFROM ${from}\nWHERE ${del[3].trim()};` };
  }
  const upd = noRet.match(/^UPDATE\s+(\S+)(?:\s+(?:AS\s+)?(?!SET\b)(\w+))?\s+SET\s+[\s\S]+?\s+WHERE\s+([\s\S]+)$/i);
  if (upd) {
    const from = `${upd[1]}${upd[2] ? " " + upd[2] : ""}`;
    return { previewSQL: `SELECT *\nFROM ${from}\nWHERE ${upd[3].trim()};`, countSQL: `SELECT COUNT(*) AS rows_affected\nFROM ${from}\nWHERE ${upd[3].trim()};` };
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Table / alias extraction + validation against the user's schema
// ---------------------------------------------------------------------------

const RESERVED_AFTER_TABLE = new Set([
  "WHERE", "ON", "JOIN", "INNER", "LEFT", "RIGHT", "FULL", "CROSS", "GROUP", "ORDER", "LIMIT", "HAVING", "UNION", "INTERSECT", "EXCEPT",
  "SET", "USING", "NATURAL", "OUTER", "VALUES", "SELECT", "RETURNING", "OFFSET", "FETCH", "WINDOW", "AS", "FOR", "LATERAL",
]);

export interface TableRef { table: string; alias?: string }

export function extractTableRefs(sql: string): { refs: TableRef[]; ctes: Set<string> } {
  let s = stripSQL(sql);
  // remove EXTRACT(x FROM y), SUBSTRING(x FROM y), TRIM(x FROM y) so their FROM is not read as a table
  s = s.replace(/\b(?:EXTRACT|SUBSTRING|TRIM|OVERLAY)\s*\((?:[^()]|\([^()]*\))*\)/gi, " X ");
  const ctes = new Set<string>();
  const cteRe = /(?:\bWITH(?:\s+RECURSIVE)?|,)\s*(\w+)\s*(?:\([^)]*\))?\s+AS\s*\(/gi;
  let c: RegExpExecArray | null;
  while ((c = cteRe.exec(s)) !== null) ctes.add(c[1].toLowerCase());

  const refs: TableRef[] = [];
  const id = "((?:[`\"\\[]?\\w+[`\"\\]]?\\.)*[`\"\\[]?\\w+[`\"\\]]?)";
  const re = new RegExp(`\\b(FROM|JOIN|UPDATE|INTO)\\s+${id}(?:\\s+(?:AS\\s+)?(\\w+))?`, "gi");
  let m: RegExpExecArray | null;
  const addRef = (rawName: string, aliasCandidate?: string) => {
    const table = rawName.replace(/[`"\[\]]/g, "").split(".").pop() || rawName;
    if (!table || /^\d/.test(table)) return;
    const alias = aliasCandidate && !RESERVED_AFTER_TABLE.has(aliasCandidate.toUpperCase()) ? aliasCandidate : undefined;
    refs.push({ table, alias });
  };
  while ((m = re.exec(s)) !== null) {
    const kw = m[1].toUpperCase();
    const after = s.slice(m.index + m[0].length - (m[3] ? 0 : 0));
    const nameEnd = m.index + m[0].indexOf(m[2]) + m[2].length;
    // function call like FROM generate_series(...)
    if (kw !== "INTO" && kw !== "UPDATE" && /^\s*\(/.test(s.slice(nameEnd)) && !m[3]) continue;
    addRef(m[2], m[3]);
    // comma-joined tables: FROM a x, b y
    if (kw === "FROM") {
      let pos = m.index + m[0].length;
      const commaRe = new RegExp(`^\\s*,\\s*${id}(?:\\s+(?:AS\\s+)?(\\w+))?`, "i");
      for (;;) {
        const cm = commaRe.exec(s.slice(pos));
        if (!cm) break;
        addRef(cm[1], cm[2]);
        pos += cm[0].length;
      }
      re.lastIndex = Math.max(re.lastIndex, pos);
    }
    void after;
  }
  return { refs, ctes };
}

export interface SchemaValidation { missingTables: string[]; missingColumns: string[] }

export function validateAgainstSchema(sql: string, tables: ParsedTable[]): SchemaValidation {
  const result: SchemaValidation = { missingTables: [], missingColumns: [] };
  if (tables.length === 0) return result;
  const byName = new Map(tables.map(t => [t.name.toLowerCase(), t]));
  const { refs, ctes } = extractTableRefs(sql);
  const aliasMap = new Map<string, ParsedTable | null>();

  for (const r of refs) {
    const key = r.table.toLowerCase();
    if (ctes.has(key)) { aliasMap.set(key, null); if (r.alias) aliasMap.set(r.alias.toLowerCase(), null); continue; }
    if (/^(pg_|information_schema|sqlite_|sys)/i.test(key)) continue;
    const t = byName.get(key);
    if (!t) {
      if (!result.missingTables.includes(r.table)) result.missingTables.push(r.table);
      continue;
    }
    aliasMap.set(key, t);
    if (r.alias) aliasMap.set(r.alias.toLowerCase(), t);
  }

  const body = stripSQL(sql);
  const qualified = /\b([A-Za-z_]\w*)\.([A-Za-z_]\w*)\b/g;
  let m: RegExpExecArray | null;
  while ((m = qualified.exec(body)) !== null) {
    const t = aliasMap.get(m[1].toLowerCase());
    if (!t) continue;
    if (!t.columns.some(c => c.name.toLowerCase() === m![2].toLowerCase())) {
      const label = `${m[1]}.${m[2]}`;
      if (!result.missingColumns.includes(label)) result.missingColumns.push(label);
    }
  }
  return result;
}
