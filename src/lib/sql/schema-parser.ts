export interface ParsedColumn {
  name: string;
  type: string;
  nullable: boolean;
  primaryKey: boolean;
  /** Referenced table name (kept for backward compatibility) */
  foreignKey?: string;
  /** Referenced column in that table */
  foreignKeyColumn?: string;
}

export interface ParsedTable {
  name: string;
  columns: ParsedColumn[];
}

export interface ParsedSchema {
  tables: ParsedTable[];
  raw: string;
  source: string;
}

export interface Relationship {
  fromTable: string;   // child table (holds the foreign key)
  fromColumn: string;
  toTable: string;     // parent table (referenced)
  toColumn: string;
  /** explicit = declared with FOREIGN KEY / REFERENCES, inferred = guessed from column names */
  kind: "explicit" | "inferred";
}

const unquote = (s: string) => s.replace(/[`"'\[\]]/g, "").trim();
const lastPart = (s: string) => unquote(s.split(".").pop() || s);
const splitCols = (s: string) => s.split(",").map(unquote).filter(Boolean);
const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Returns the text between the "(" found at/after `from` and its matching ")" (quote-aware). */
function extractBalanced(text: string, from: number): { body: string; end: number } | null {
  const start = text.indexOf("(", from);
  if (start === -1) return null;
  let depth = 0;
  let quote: string | null = null;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") { quote = ch; continue; }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return { body: text.slice(start + 1, i), end: i + 1 };
    }
  }
  return null;
}

function splitTopLevel(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = "";
  let quote: string | null = null;
  for (const ch of body) {
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") { quote = ch; cur += ch; continue; }
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) { parts.push(cur.trim()); cur = ""; } else cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

const IDENT = "(?:[`\"\\[]?\\w+[`\"\\]]?\\.)*[`\"\\[]?\\w+[`\"\\]]?";

export function parseSQLSchema(sql: string): ParsedTable[] {
  const tables: ParsedTable[] = [];
  const cleaned = sql
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/--[^\n]*/g, "")
    .replace(/^\s*(CREATE\s+DATABASE|USE|DROP\s+DATABASE)[^\n;]*;?/gim, "");

  // ---- CREATE TABLE ----
  const createRe = new RegExp(`CREATE\\s+(?:TEMP(?:ORARY)?\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(${IDENT})`, "gi");
  let m: RegExpExecArray | null;
  while ((m = createRe.exec(cleaned)) !== null) {
    const tableName = lastPart(m[1]);
    const block = extractBalanced(cleaned, m.index + m[0].length);
    if (!block) continue;
    createRe.lastIndex = block.end;

    const columns: ParsedColumn[] = [];
    const tablePK: string[] = [];
    const tableFKs: Array<{ cols: string[]; refTable: string; refCols: string[] }> = [];

    for (const item of splitTopLevel(block.body)) {
      const t = item.trim();
      if (!t) continue;

      const pk = t.match(/^(?:CONSTRAINT\s+\S+\s+)?PRIMARY\s+KEY\s*\(([^)]+)\)/i);
      if (pk) { tablePK.push(...splitCols(pk[1])); continue; }

      const fk = t.match(new RegExp(`^(?:CONSTRAINT\\s+\\S+\\s+)?FOREIGN\\s+KEY\\s*(?:\\S+\\s*)?\\(([^)]+)\\)\\s*REFERENCES\\s+(${IDENT})\\s*(?:\\(([^)]+)\\))?`, "i"));
      if (fk) {
        tableFKs.push({ cols: splitCols(fk[1]), refTable: lastPart(fk[2]), refCols: fk[3] ? splitCols(fk[3]) : [] });
        continue;
      }
      if (/^(?:CONSTRAINT\s+\S+\s+)?(UNIQUE|CHECK)\b|^(INDEX|KEY|FULLTEXT|SPATIAL|EXCLUDE|PERIOD|LIKE)\b/i.test(t)) continue;

      const colMatch = t.match(/^[`"'\[]?(\w+)[`"'\]]?\s+(\w+(?:\s+(?:VARYING|PRECISION))?(?:\s*\(\s*\d+(?:\s*,\s*\d+)?\s*\))?)/i);
      if (!colMatch) continue;
      const colName = colMatch[1];
      if (/^(FOREIGN|PRIMARY|UNIQUE|INDEX|KEY|CONSTRAINT|CHECK|REFERENCES|ON|WITH|ENGINE|CHARSET|COLLATE|AUTO_INCREMENT|DEFAULT|COMMENT)$/i.test(colName)) continue;

      const ref = t.match(new RegExp(`REFERENCES\\s+(${IDENT})\\s*(?:\\(\\s*[\`"']?(\\w+)[\`"']?\\s*\\))?`, "i"));
      const isPK = /PRIMARY\s+KEY/i.test(t);
      columns.push({
        name: colName,
        type: colMatch[2].toUpperCase().replace(/\s+/g, " ").replace(/\s*\(\s*/g, "(").replace(/\s*,\s*/g, ",").replace(/\s*\)/g, ")"),
        nullable: !/NOT\s+NULL/i.test(t) && !isPK,
        primaryKey: isPK,
        foreignKey: ref ? lastPart(ref[1]) : undefined,
        foreignKeyColumn: ref?.[2],
      });
    }

    tablePK.forEach(p => {
      const c = columns.find(x => sameName(x.name, p));
      if (c) { c.primaryKey = true; c.nullable = false; }
    });
    tableFKs.forEach(f => f.cols.forEach((col, i) => {
      const c = columns.find(x => sameName(x.name, col));
      if (c) { c.foreignKey = f.refTable; c.foreignKeyColumn = f.refCols[i]; }
    }));

    if (columns.length > 0) tables.push({ name: tableName, columns });
  }

  // ---- ALTER TABLE ... ADD PRIMARY KEY / FOREIGN KEY ----
  const alterRe = new RegExp(
    `ALTER\\s+TABLE\\s+(?:ONLY\\s+)?(${IDENT})\\s+ADD\\s+(?:CONSTRAINT\\s+\\S+\\s+)?(PRIMARY\\s+KEY|FOREIGN\\s+KEY)\\s*\\(([^)]+)\\)(?:\\s*REFERENCES\\s+(${IDENT})\\s*(?:\\(([^)]+)\\))?)?`,
    "gi"
  );
  let a: RegExpExecArray | null;
  while ((a = alterRe.exec(cleaned)) !== null) {
    const table = tables.find(t => sameName(t.name, lastPart(a![1])));
    if (!table) continue;
    const cols = splitCols(a[3]);
    if (/PRIMARY/i.test(a[2])) {
      cols.forEach(cn => { const c = table.columns.find(x => sameName(x.name, cn)); if (c) { c.primaryKey = true; c.nullable = false; } });
    } else if (a[4]) {
      const refCols = a[5] ? splitCols(a[5]) : [];
      cols.forEach((cn, i) => {
        const c = table.columns.find(x => sameName(x.name, cn));
        if (c) { c.foreignKey = lastPart(a![4]); c.foreignKeyColumn = refCols[i]; }
      });
    }
  }
  return tables;
}

function singular(n: string) { return n.endsWith("ies") ? n.slice(0, -3) + "y" : n.endsWith("s") ? n.slice(0, -1) : n; }

/** All table links: declared FOREIGN KEYs first, then (clearly marked) inferred links from column names. */
export function getRelationships(tables: ParsedTable[]): Relationship[] {
  const rels: Relationship[] = [];
  const find = (n: string) => tables.find(t => sameName(t.name, n));
  const pkOf = (t: ParsedTable) => {
    const pks = t.columns.filter(c => c.primaryKey);
    return pks.length === 1 ? pks[0].name : (t.columns.find(c => sameName(c.name, "id"))?.name ?? pks[0]?.name ?? "id");
  };
  const exists = (ft: string, fc: string) => rels.some(r => sameName(r.fromTable, ft) && sameName(r.fromColumn, fc));

  for (const t of tables) {
    for (const c of t.columns) {
      if (!c.foreignKey) continue;
      const target = find(c.foreignKey);
      if (!target) continue;
      const toCol = c.foreignKeyColumn && target.columns.some(x => sameName(x.name, c.foreignKeyColumn!))
        ? target.columns.find(x => sameName(x.name, c.foreignKeyColumn!))!.name
        : pkOf(target);
      rels.push({ fromTable: t.name, fromColumn: c.name, toTable: target.name, toColumn: toCol, kind: "explicit" });
    }
  }

  for (const t of tables) {
    const soleKey = t.columns.filter(c => c.primaryKey).length === 1 ? t.columns.find(c => c.primaryKey)!.name : null;
    for (const c of t.columns) {
      if (c.foreignKey || exists(t.name, c.name)) continue;
      const lc = c.name.toLowerCase();
      if (lc === "id") continue;
      // Rule 1: column has the same name as the primary key of another table (e.g. employees.department_id -> departments.department_id)
      if (!(soleKey && sameName(soleKey, c.name))) {
        const hit = tables.find(u => !sameName(u.name, t.name) && u.columns.some(x => x.primaryKey && sameName(x.name, c.name)));
        if (hit) {
          rels.push({ fromTable: t.name, fromColumn: c.name, toTable: hit.name, toColumn: hit.columns.find(x => sameName(x.name, c.name))!.name, kind: "inferred" });
          continue;
        }
      }
      // Rule 2: "<table>_id" naming (e.g. orders.customer_id -> customers.id)
      if (lc.endsWith("_id")) {
        const prefix = lc.slice(0, -3);
        const hit = tables.find(u => !sameName(u.name, t.name) && [prefix, prefix + "s", prefix + "es", singular(prefix)].includes(u.name.toLowerCase()));
        if (hit) rels.push({ fromTable: t.name, fromColumn: c.name, toTable: hit.name, toColumn: pkOf(hit), kind: "inferred" });
      }
    }
  }
  return rels;
}

/** Compact schema description for AI prompts (cheaper and clearer than raw DDL). */
export function schemaToPrompt(tables: ParsedTable[], rels: Relationship[] = getRelationships(tables)): string {
  const lines = tables.map(t =>
    `${t.name}(${t.columns.map(c => `${c.name} ${c.type}${c.primaryKey ? " PK" : ""}${c.foreignKey ? ` FK->${c.foreignKey}${c.foreignKeyColumn ? "." + c.foreignKeyColumn : ""}` : ""}`).join(", ")})`
  );
  const relLines = rels.map(r => `${r.fromTable}.${r.fromColumn} -> ${r.toTable}.${r.toColumn}${r.kind === "inferred" ? " (inferred)" : ""}`);
  return `Tables:\n${lines.join("\n")}${relLines.length ? `\n\nRelationships (child -> parent):\n${relLines.join("\n")}` : ""}`;
}

export function parseCSVSchema(csv: string, tableName = "imported_data"): ParsedTable {
  const lines = csv.split("\n").filter(Boolean);
  const headers = lines[0].split(",").map(h => h.trim().replace(/"/g, ""));
  const sampleRow = lines[1]?.split(",").map(v => v.trim()) || [];
  const columns = headers.map((h, i) => {
    const val = sampleRow[i] || "";
    const type = /^\d+$/.test(val) ? "INTEGER" : /^\d+\.\d+$/.test(val) ? "DECIMAL(10,2)" : /^\d{4}-\d{2}-\d{2}/.test(val) ? "DATE" : "VARCHAR(255)";
    return { name: h.toLowerCase().replace(/\s+/g, "_").replace(/[^a-z0-9_]/g, ""), type, nullable: true, primaryKey: h.toLowerCase() === "id" };
  }).filter(c => c.name);
  return { name: tableName, columns };
}

export function schemaToSQL(tables: ParsedTable[]): string {
  return tables.map(t => {
    const cols = t.columns.map(c =>
      `  ${c.name} ${c.type}${c.primaryKey ? " PRIMARY KEY" : ""}${!c.nullable && !c.primaryKey ? " NOT NULL" : ""}${c.foreignKey ? ` REFERENCES ${c.foreignKey}(${c.foreignKeyColumn || "id"})` : ""}`
    ).join(",\n");
    return `CREATE TABLE ${t.name} (\n${cols}\n);`;
  }).join("\n\n");
}

export function generateSampleQueries(tables: ParsedTable[], role: string): string[] {
  const queries: string[] = [];
  if (tables.length === 0) return queries;
  const t = tables[0];
  const cols = t.columns.map(c => c.name).slice(0, 5).join(", ");
  queries.push(`-- Select all from ${t.name}\nSELECT ${cols}\nFROM ${t.name}\nLIMIT 100;`);
  if (t.columns.find(c => c.name.includes("created") || c.name.includes("date"))) {
    const dateCol = t.columns.find(c => c.name.includes("created") || c.name.includes("date"))!.name;
    queries.push(`-- Recent records\nSELECT *\nFROM ${t.name}\nORDER BY ${dateCol} DESC\nLIMIT 10;`);
  }
  const rels = getRelationships(tables).filter(r => sameName(r.fromTable, t.name));
  if (rels[0]) {
    const r = rels[0];
    queries.push(`-- Join ${t.name} with ${r.toTable}\nSELECT a.*, b.*\nFROM ${t.name} a\nJOIN ${r.toTable} b ON a.${r.fromColumn} = b.${r.toColumn}\nLIMIT 50;`);
  }
  if (role !== "end_user") {
    queries.push(`-- Count by group\nSELECT ${t.columns[1]?.name || "type"}, COUNT(*) as total\nFROM ${t.name}\nGROUP BY ${t.columns[1]?.name || "type"}\nORDER BY total DESC;`);
  }
  return queries;
}
