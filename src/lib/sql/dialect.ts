import { stripSQL } from "./safety";

export type DialectId = "postgresql" | "mysql" | "sqlite" | "generic";

export const DIALECT_LABEL: Record<DialectId, string> = {
  postgresql: "PostgreSQL",
  mysql: "MySQL",
  sqlite: "SQLite",
  generic: "Generic (ANSI) SQL",
};

export function normalizeDialect(d?: string): DialectId {
  return d === "mysql" || d === "sqlite" || d === "generic" || d === "postgresql" ? d : "postgresql";
}

/** Syntax rules given to the AI so the generated SQL really matches the selected dialect. */
export function dialectPromptRules(d: DialectId): string {
  switch (d) {
    case "mysql":
      return "MySQL syntax: LIMIT n [OFFSET m]; backticks for identifiers; NOW(); IFNULL/COALESCE; GROUP_CONCAT; upsert with ON DUPLICATE KEY UPDATE; no ILIKE, no ::casts, no RETURNING, no FULL OUTER JOIN.";
    case "sqlite":
      return "SQLite syntax: LIMIT n [OFFSET m]; CURRENT_TIMESTAMP or datetime('now') (no NOW()); strftime() for dates (no EXTRACT/DATE_TRUNC); group_concat; upsert with ON CONFLICT ... DO UPDATE; no ILIKE, no ::casts, no RIGHT/FULL JOIN on old versions.";
    case "generic":
      return "Standard ANSI SQL only: FETCH FIRST n ROWS ONLY (not LIMIT, not TOP); CURRENT_TIMESTAMP; COALESCE; CAST(x AS type); no vendor functions, no ILIKE, no ::casts, no backticks, no RETURNING.";
    default:
      return "PostgreSQL syntax: LIMIT n [OFFSET m]; ILIKE and ::casts are allowed; NOW(); STRING_AGG; upsert with ON CONFLICT ... DO UPDATE; RETURNING is allowed; double quotes for identifiers.";
  }
}

export function limitClause(d: DialectId, n: number | string): string {
  return d === "generic" ? `FETCH FIRST ${n} ROWS ONLY` : `LIMIT ${n}`;
}

export function beginTransaction(d: DialectId): string {
  return d === "mysql" || d === "generic" ? "START TRANSACTION;" : "BEGIN;";
}

interface Rule { re: RegExp; bad: DialectId[]; msg: string; fix: string }
const ALL: DialectId[] = ["postgresql", "mysql", "sqlite", "generic"];

const RULES: Rule[] = [
  { re: /\bILIKE\b/i, bad: ["mysql", "sqlite", "generic"], msg: "ILIKE is PostgreSQL-only", fix: "Use LIKE (case-insensitive by default in MySQL/SQLite) or LOWER(col) LIKE LOWER(...)" },
  { re: /::\s*[a-z_]/i, bad: ["mysql", "sqlite", "generic"], msg: "The :: cast operator is PostgreSQL-only", fix: "Use CAST(expr AS type)" },
  { re: /\bON\s+CONFLICT\b/i, bad: ["mysql", "generic"], msg: "ON CONFLICT is not supported here", fix: "MySQL: ON DUPLICATE KEY UPDATE; standard SQL: MERGE" },
  { re: /\bON\s+DUPLICATE\s+KEY\b/i, bad: ["postgresql", "sqlite", "generic"], msg: "ON DUPLICATE KEY UPDATE is MySQL-only", fix: "Use ON CONFLICT (...) DO UPDATE (PostgreSQL/SQLite) or MERGE (standard SQL)" },
  { re: /\bRETURNING\b/i, bad: ["mysql", "generic"], msg: "RETURNING is not supported here", fix: "Run a separate SELECT after the change" },
  { re: /\bNOW\s*\(\s*\)/i, bad: ["sqlite", "generic"], msg: "NOW() is not available here", fix: "Use CURRENT_TIMESTAMP" },
  { re: /`/, bad: ["postgresql", "generic"], msg: "Backtick quoting is MySQL-specific", fix: "Quote identifiers with double quotes" },
  { re: /\bTOP\s+\d+/i, bad: ALL, msg: "TOP n is SQL Server syntax", fix: "Use LIMIT n (or FETCH FIRST n ROWS ONLY in standard SQL)" },
  { re: /\bLIMIT\s+\d+/i, bad: ["generic"], msg: "LIMIT is not part of standard SQL", fix: "Use FETCH FIRST n ROWS ONLY" },
  { re: /\bFETCH\s+FIRST\b/i, bad: ["mysql", "sqlite"], msg: "FETCH FIRST is not supported here", fix: "Use LIMIT n" },
  { re: /\bSTRING_AGG\s*\(/i, bad: ["mysql", "sqlite", "generic"], msg: "STRING_AGG is not available here", fix: "MySQL/SQLite: GROUP_CONCAT(...)" },
  { re: /\bGROUP_CONCAT\s*\(/i, bad: ["postgresql", "generic"], msg: "GROUP_CONCAT is MySQL/SQLite-only", fix: "Use STRING_AGG(...)" },
  { re: /\bIFNULL\s*\(/i, bad: ["postgresql", "generic"], msg: "IFNULL is MySQL/SQLite-only", fix: "Use COALESCE(...)" },
  { re: /\bDATE_TRUNC\s*\(/i, bad: ["mysql", "sqlite", "generic"], msg: "DATE_TRUNC is PostgreSQL-only", fix: "MySQL: DATE_FORMAT / DATE(); SQLite: strftime()" },
  { re: /\bDATE_FORMAT\s*\(/i, bad: ["postgresql", "sqlite", "generic"], msg: "DATE_FORMAT is MySQL-only", fix: "PostgreSQL: TO_CHAR; SQLite: strftime" },
  { re: /\bSTRFTIME\s*\(/i, bad: ["postgresql", "mysql", "generic"], msg: "strftime is SQLite-only", fix: "PostgreSQL: TO_CHAR / EXTRACT; MySQL: DATE_FORMAT" },
  { re: /\bEXTRACT\s*\(/i, bad: ["sqlite"], msg: "EXTRACT is not supported in SQLite", fix: "Use strftime('%Y', col)" },
  { re: /\bFULL\s+(OUTER\s+)?JOIN\b/i, bad: ["mysql"], msg: "FULL OUTER JOIN is not supported in MySQL", fix: "Combine LEFT JOIN and RIGHT JOIN with UNION" },
  { re: /\bAUTO_INCREMENT\b/i, bad: ["postgresql", "sqlite", "generic"], msg: "AUTO_INCREMENT is MySQL-only", fix: "PostgreSQL: SERIAL or GENERATED ... AS IDENTITY; SQLite: INTEGER PRIMARY KEY AUTOINCREMENT" },
  { re: /\b(BIG|SMALL)?SERIAL\b/i, bad: ["mysql", "sqlite", "generic"], msg: "SERIAL is PostgreSQL-only", fix: "MySQL: AUTO_INCREMENT; SQLite: INTEGER PRIMARY KEY" },
  { re: /\bSTART\s+TRANSACTION\b/i, bad: ["sqlite"], msg: "START TRANSACTION is not supported in SQLite", fix: "Use BEGIN" },
];

/** Flags syntax that will NOT run on the selected dialect (static check — nothing is executed). */
export function checkDialect(sql: string, d: DialectId): Array<{ message: string; fix: string }> {
  const s = stripSQL(sql);
  const out: Array<{ message: string; fix: string }> = [];
  for (const r of RULES) {
    if (r.bad.includes(d) && r.re.test(s)) out.push({ message: `${r.msg} (selected dialect: ${DIALECT_LABEL[d]})`, fix: r.fix });
  }
  return out;
}

/** Adapts the (PostgreSQL-flavoured) starter templates to the selected dialect. */
export function adaptTemplateSQL(sql: string, d: DialectId): string {
  if (d === "postgresql") return sql;
  let out = sql.replace(/\bILIKE\b/g, "LIKE");
  if (d === "mysql" || d === "generic") out = out.replace(/\bBEGIN;/g, "START TRANSACTION;");
  if (d === "sqlite" || d === "generic") out = out.replace(/\bNOW\(\)/g, "CURRENT_TIMESTAMP");
  if (d === "mysql") {
    out = out.replace(/ON CONFLICT \([^)]*\)\s*DO UPDATE SET ([\s\S]+?);/, (_m, a: string) => `ON DUPLICATE KEY UPDATE ${a.replace(/EXCLUDED\.(\w+)/g, "VALUES($1)")};`);
  }
  if (d === "generic") {
    out = out.replace(/ON CONFLICT \([^)]*\)\s*DO UPDATE SET [\s\S]+?;/, "-- Standard SQL has no ON CONFLICT: use MERGE INTO ... USING ... WHEN MATCHED THEN UPDATE ...;");
    out = out.replace(/LIMIT (\d+) OFFSET (\d+)/g, "OFFSET $2 ROWS FETCH FIRST $1 ROWS ONLY").replace(/LIMIT (\d+)/g, "FETCH FIRST $1 ROWS ONLY");
  }
  return out;
}
