import { parseSQLSchema, getRelationships, ParsedTable, Relationship } from "./schema-parser";
import { stripSQL, extractTableRefs } from "./safety";
import { limitClause as dialectLimit, normalizeDialect } from "./dialect";

export interface Warning { type: string; message: string; severity: "low" | "medium" | "high" | "critical"; fix?: string }
export interface IndexSuggestion { column: string; table: string; reason: string; confidence: number; estimatedBenefit: string; sql: string }
export interface HealthScore { performance: number; security: number; readability: number; optimization: number; overall: number }
export interface ComplexityResult { score: number; rating: "Simple" | "Moderate" | "Complex" | "Very Complex"; joins: number; subqueries: number; aggregations: number; nesting: number }
export interface PlaygroundMetrics { executionCost: number; memoryMB: number; estimatedRows: number }

const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const SQL_WORDS = new Set(["AND", "OR", "NOT", "NULL", "TRUE", "FALSE", "SELECT", "FROM", "WHERE", "IS", "IN", "LIKE", "BETWEEN", "EXISTS", "CASE", "WHEN", "THEN", "ELSE", "END"]);

/** Estimated "after" numbers. These are heuristics, NOT measured values. */
export function estimateAfter(before: PlaygroundMetrics, improvementCount: number): PlaygroundMetrics {
  const cut = Math.min(0.7, improvementCount * 0.18);
  return {
    executionCost: Math.max(1, Math.round(before.executionCost * (1 - cut))),
    memoryMB: Math.max(1, Math.round(before.memoryMB * (1 - cut))),
    estimatedRows: Math.max(1, Math.round(before.estimatedRows * (1 - cut * 0.8))),
  };
}

export function analyzeSQL(sql: string, schemaTables: ParsedTable[] = []): {
  warnings: Warning[]; indexes: IndexSuggestion[]; health: HealthScore;
  complexity: ComplexityResult; optimized: string; before: PlaygroundMetrics; after: PlaygroundMetrics; improvements: string[];
} {
  const s = stripSQL(sql);
  const warnings: Warning[] = [];
  const indexes: IndexSuggestion[] = [];
  const improvements: string[] = [];
  const { refs } = extractTableRefs(sql);
  const byName = new Map(schemaTables.map(t => [t.name.toLowerCase(), t]));

  if (/SELECT\s+(DISTINCT\s+)?\*/i.test(s)) {
    warnings.push({ type: "select_star", message: "SELECT * fetches all columns — specify only needed columns", severity: "medium", fix: "Replace * with explicit column list" });
  }
  if (/^\s*(UPDATE|DELETE)/i.test(s) && !/\bWHERE\b/i.test(s)) {
    warnings.push({ type: "no_where", message: "UPDATE/DELETE without WHERE — affects ALL rows!", severity: "critical", fix: "Add a WHERE clause" });
  }
  if (/\bFROM\s+\w+(\s+\w+)?\s*,\s*\w+/i.test(s)) {
    warnings.push({ type: "implicit_join", message: "Implicit comma join detected — use explicit JOIN syntax", severity: "medium", fix: "Use JOIN ... ON ..." });
  }
  if (/\bWHERE\b[\s\S]*\b(UPPER|LOWER|SUBSTR|SUBSTRING|DATE|YEAR|MONTH|CAST)\s*\(/i.test(s)) {
    warnings.push({ type: "function_on_column", message: "Function on column in WHERE can disable index usage", severity: "high", fix: "Compare the raw column (e.g. use a range instead of YEAR(col) = 2024)" });
  }
  if (/SELECT\s+DISTINCT/i.test(s) && !/GROUP\s+BY/i.test(s)) {
    warnings.push({ type: "distinct_no_group", message: "DISTINCT without GROUP BY may indicate a JOIN fan-out", severity: "low" });
  }
  if (/\bLIMIT\s+\d+/i.test(s) && !/ORDER\s+BY/i.test(s)) {
    warnings.push({ type: "limit_no_order", message: "LIMIT without ORDER BY returns non-deterministic results", severity: "medium", fix: "Add ORDER BY before LIMIT" });
  }
  if (/\bWHERE\b[\s\S]*\(\s*SELECT/i.test(s)) {
    warnings.push({ type: "subquery_where", message: "Subquery in WHERE — consider JOIN or CTE for better performance", severity: "medium" });
  }
  if ((s.match(/\bSELECT\b/gi) || []).length > 2) {
    warnings.push({ type: "multiple_selects", message: "Multiple nested SELECTs — review for repeated/N+1 style access", severity: "high" });
  }
  if (/\bWHERE\b[\s\S]*?(\w+)\s*=\s*[^\s]+\s+OR\s+\1\s*=/i.test(s)) {
    warnings.push({ type: "or_equals", message: "Multiple OR conditions on one column — consider IN (...)", severity: "low", fix: "Replace x=1 OR x=2 with x IN (1,2)" });
  }
  if (/LIKE\s+'%/i.test(sql)) {
    warnings.push({ type: "leading_wildcard", message: "LIKE '%...' (leading wildcard) cannot use a normal index", severity: "medium", fix: "Use a prefix search (LIKE 'abc%') or a full-text index" });
  }

  // ---- Index suggestions (validated against the schema when we have one) ----
  const aliasMap = new Map<string, string>();
  refs.forEach(r => { aliasMap.set(r.table.toLowerCase(), r.table); if (r.alias) aliasMap.set(r.alias.toLowerCase(), r.table); });
  const ownerOf = (qualifier: string | undefined, col: string): string | undefined => {
    if (qualifier) return aliasMap.get(qualifier.toLowerCase());
    if (refs.length === 1) return refs[0].table;
    const cands = refs.filter(r => byName.get(r.table.toLowerCase())?.columns.some(c => sameName(c.name, col)));
    return cands.length === 1 ? cands[0].table : undefined;
  };
  const seen = new Set<string>();
  const addIndex = (table: string | undefined, col: string, reason: string, confidence: number) => {
    if (!table) return;
    const t = byName.get(table.toLowerCase());
    if (schemaTables.length > 0) {
      const colDef = t?.columns.find(c => sameName(c.name, col));
      if (!t || !colDef) return;                 // column does not exist in that table
      if (colDef.primaryKey && t.columns.filter(c => c.primaryKey).length === 1) return; // PK is already indexed
    }
    const key = `${table}.${col}`.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    indexes.push({ column: col, table, reason, confidence, estimatedBenefit: "Avoids a full table scan on large tables (estimate)", sql: `CREATE INDEX idx_${table}_${col} ON ${table}(${col});` });
  };
  const joinRe = /\bON\s+(\w+)\.(\w+)\s*=\s*(\w+)\.(\w+)/gi;
  let jm: RegExpExecArray | null;
  while ((jm = joinRe.exec(s)) !== null) {
    addIndex(ownerOf(jm[1], jm[2]), jm[2], "Column used in JOIN condition", 90);
    addIndex(ownerOf(jm[3], jm[4]), jm[4], "Column used in JOIN condition", 90);
  }
  const whereText = s.match(/\bWHERE\b([\s\S]*?)(?=\bGROUP\s+BY\b|\bORDER\s+BY\b|\bLIMIT\b|\bHAVING\b|$)/i)?.[1] || "";
  const condRe = /(?:(\w+)\.)?(\w+)\s*(=|<>|!=|>=|<=|>|<|\bLIKE\b|\bILIKE\b|\bIN\b|\bBETWEEN\b)/gi;
  let cm: RegExpExecArray | null;
  while ((cm = condRe.exec(whereText)) !== null) {
    if (SQL_WORDS.has(cm[2].toUpperCase()) || /^\d/.test(cm[2])) continue;
    const range = /[<>]|BETWEEN/i.test(cm[3]);
    const wildcard = /LIKE/i.test(cm[3]) && /LIKE\s+'%/i.test(sql);
    if (wildcard) continue;
    addIndex(ownerOf(cm[1], cm[2]), cm[2], range ? "Column used in range filter (WHERE)" : "Column used in WHERE filter", range ? 70 : 85);
  }

  // ---- Health ----
  const perfDeductions = warnings.filter(w => ["select_star", "function_on_column", "subquery_where", "leading_wildcard"].includes(w.type)).length * 15;
  const secDeductions = warnings.filter(w => w.severity === "critical").length * 30;
  const readDeductions = warnings.filter(w => ["implicit_join", "or_equals"].includes(w.type)).length * 10;
  const optDeductions = warnings.filter(w => ["limit_no_order", "distinct_no_group", "multiple_selects"].includes(w.type)).length * 12;
  const performance = Math.max(10, 100 - perfDeductions);
  const security = Math.max(10, 100 - secDeductions);
  const readability = Math.max(10, 100 - readDeductions);
  const optimization = Math.max(10, 100 - optDeductions);
  const overall = Math.round((performance + security + readability + optimization) / 4);

  // ---- Complexity ----
  const joins = (s.match(/\bJOIN\b/gi) || []).length;
  const subqueries = (s.match(/\(\s*SELECT/gi) || []).length;
  const aggregations = (s.match(/\b(COUNT|SUM|AVG|MIN|MAX)\s*\(|\bGROUP\s+BY\b/gi) || []).length;
  let depth = 0, nesting = 0;
  for (const ch of s) { if (ch === "(") { depth++; nesting = Math.max(nesting, depth); } else if (ch === ")") depth--; }
  const score = joins * 2 + subqueries * 3 + aggregations + nesting;
  const rating = score < 3 ? "Simple" : score < 8 ? "Moderate" : score < 15 ? "Complex" : "Very Complex";

  // ---- Rule-based rewrites (only real changes are reported as improvements) ----
  let optimized = sql;
  const starMatch = /^(\s*SELECT\s+)\*(\s+FROM\b)/i.exec(sql);
  if (starMatch && refs.length === 1) {
    const t = byName.get(refs[0].table.toLowerCase());
    if (t && t.columns.length > 0) {
      optimized = optimized.replace(/^(\s*SELECT\s+)\*(\s+FROM\b)/i, `$1${t.columns.map(c => c.name).join(", ")}$2`);
      improvements.push(`Replaced SELECT * with the ${t.columns.length} real columns of ${t.name}`);
    }
  }
  const orIn = /\bWHERE\s+([\w.]+)\s*=\s*('[^']*'|\d+(?:\.\d+)?)((?:\s+OR\s+\1\s*=\s*(?:'[^']*'|\d+(?:\.\d+)?))+)\s*(?=GROUP\b|ORDER\b|LIMIT\b|HAVING\b|;|$)/i.exec(optimized);
  if (orIn) {
    const vals = [orIn[2], ...Array.from(orIn[3].matchAll(/=\s*('[^']*'|\d+(?:\.\d+)?)/g)).map(x => x[1])];
    optimized = optimized.replace(orIn[0], `WHERE ${orIn[1]} IN (${vals.join(", ")}) `).replace(/\s+;/, ";");
    improvements.push("Replaced repeated OR conditions with IN (...)");
  }

  // ---- Heuristic metrics (clearly an estimate, not a measurement) ----
  const tableCount = Math.max(refs.length, 1);
  const beforeRows = Math.round(10000 * tableCount * (joins + 1) * (subqueries * 2 + 1));
  const beforeCost = Math.round(beforeRows / 54) + warnings.length * 12;
  const beforeMemory = Math.max(1, Math.round(beforeRows * 1.7 / 1000));
  const before = { executionCost: beforeCost, memoryMB: beforeMemory, estimatedRows: beforeRows };
  const after = estimateAfter(before, improvements.length);

  return {
    warnings, indexes, health: { performance, security, readability, optimization, overall },
    complexity: { score, rating, joins, subqueries, aggregations, nesting },
    optimized, before, after, improvements,
  };
}

// ===========================================================================
// Rule-based NL -> SQL (used when the AI is unavailable). Schema aware.
// ===========================================================================

export type RuleSQLResult =
  | { ok: true; sql: string; notes: string[] }
  | { ok: false; code: "NOT_A_QUERY" | "ROLE_BLOCKED"; message: string };

const STOP = new Set(["the", "a", "an", "all", "me", "of", "from", "in", "on", "with", "and", "or", "to", "for", "by", "per", "each", "show", "list", "display", "get", "find", "fetch", "give", "select", "view", "see", "top", "first", "number", "count", "total", "how", "many", "what", "is", "are", "who", "which", "their", "its", "that", "have", "has", "where", "whose", "than", "more", "less", "greater", "above", "below", "under", "over", "average", "avg", "sum", "max", "min", "highest", "lowest", "maximum", "minimum", "sabhi", "saare", "dikhao", "batao", "kitne", "kitni", "ka", "ki", "ke", "me", "mein", "se", "sabse", "zyada", "jyada", "kam", "wale", "wali"]);
const QUERY_VERBS = /\b(show|list|display|get|find|fetch|give|select|view|see|dikhao|dikha|batao|bata|nikalo|search|retrieve|which|what|who|all|every|sabhi|saare|count|how many|kitne|kitni|average|avg|sum|total|top|highest|lowest|maximum|minimum)\b/;
const MEASURE_HINT = ["salary", "price", "amount", "cost", "total", "marks", "score", "quantity", "age", "revenue", "sales", "budget", "balance", "cgpa", "rating"];

const singularOf = (w: string) => (w.endsWith("ies") ? w.slice(0, -3) + "y" : w.endsWith("es") && /(ss|sh|ch|x)es$/.test(w) ? w.slice(0, -2) : w.endsWith("s") ? w.slice(0, -1) : w);
const pluralOf = (w: string) => (w.endsWith("s") ? w : w.endsWith("y") ? w.slice(0, -1) + "ies" : w + "s");
const isNumericType = (t: string) => /INT|DEC|NUM|FLOAT|DOUBLE|REAL|MONEY|SERIAL/i.test(t);

function scoreTable(t: ParsedTable, words: string[]): number {
  const n = t.name.toLowerCase();
  let score = 0;
  if (words.includes(n) || words.includes(singularOf(n)) || words.includes(pluralOf(n))) score += 4;
  else if (n.split("_").some(p => p.length > 3 && (words.includes(p) || words.includes(singularOf(p)) || words.includes(pluralOf(p))))) score += 3;
  let colHits = 0;
  for (const c of t.columns) {
    const cn = c.name.toLowerCase();
    if (words.includes(cn) || cn.split("_").every(p => words.includes(p))) colHits++;
  }
  // earlier mention wins ties ("employees with their department name" -> employees)
  const pos = words.findIndex(w => w === n || w === singularOf(n) || w === pluralOf(n));
  const earlyBonus = pos >= 0 ? ((words.length - pos) / words.length) * 0.6 : 0;
  return score + Math.min(colHits, 3) * 0.1 + earlyBonus;
}

function mentionedColumns(t: ParsedTable, text: string, words: string[]): string[] {
  const out: string[] = [];
  for (const c of t.columns) {
    const cn = c.name.toLowerCase();
    const phrase = cn.replace(/_/g, " ");
    if (cn === "id") continue;
    if (words.includes(cn) || new RegExp(`\\b${phrase}\\b`).test(text) || words.includes(pluralOf(cn))) out.push(c.name);
  }
  if ((words.includes("name") || words.includes("names")) && !out.some(c => /name/i.test(c))) t.columns.filter(c => /name/i.test(c.name) && !out.includes(c.name)).forEach(c => out.push(c.name));
  return out;
}

function nameLikeColumns(t: ParsedTable): string[] {
  const n = t.columns.filter(c => /(^|_)(name|title)$/i.test(c.name) || /name/i.test(c.name)).map(c => c.name);
  return n.slice(0, 2);
}

function pickMeasure(t: ParsedTable | undefined, text: string, words: string[]): string | undefined {
  if (!t) return MEASURE_HINT.find(h => words.includes(h));
  const numeric = t.columns.filter(c => isNumericType(c.type) && !c.primaryKey && !/_id$/i.test(c.name));
  return numeric.find(c => words.includes(c.name.toLowerCase()))?.name
    ?? numeric.find(c => MEASURE_HINT.includes(c.name.toLowerCase()))?.name
    ?? numeric[0]?.name;
}

function findPath(start: string, target: string, rels: Relationship[]): Relationship[] | null {
  const queue: Array<{ node: string; path: Relationship[] }> = [{ node: start, path: [] }];
  const seen = new Set([start.toLowerCase()]);
  while (queue.length) {
    const { node, path } = queue.shift()!;
    if (sameName(node, target)) return path;
    for (const r of rels) {
      const next = sameName(r.fromTable, node) ? r.toTable : sameName(r.toTable, node) ? r.fromTable : null;
      if (next && !seen.has(next.toLowerCase())) { seen.add(next.toLowerCase()); queue.push({ node: next, path: [...path, r] }); }
    }
  }
  return null;
}

export function generateRuleBasedSQL(nl: string, role: string, schema?: string, dialectInput?: string): RuleSQLResult {
  const dialect = normalizeDialect(dialectInput);
  const text = nl.toLowerCase().replace(/[^a-z0-9_%.\s<>=@'-]/g, " ").replace(/\s+/g, " ").trim();
  const words = text.split(" ").filter(Boolean);
  // words used only as a grouping phrase ("... by department") must not decide the main table
  const scoreWords = words.filter((w, i) => !(i > 0 && /^(by|per|each|wise)$/.test(words[i - 1]) && !/^(salary|price|amount)$/.test(w)));
  const tables = schema ? parseSQLSchema(schema) : [];
  const rels = getRelationships(tables);
  const notes: string[] = [];

  const wantsDelete = /\b(delete|remove|hatao|hata do|mita|erase)\b/.test(text);
  const wantsUpdate = /\b(update|change|modify|set|increase|decrease|raise|reduce|badha|badhao|ghata)\b/.test(text);
  const wantsInsert = /\b(insert|add new|add a|create new|new record|naya|naye|jodo)\b/.test(text);
  const writeIntent = wantsDelete ? "DELETE" : wantsUpdate ? "UPDATE" : wantsInsert ? "INSERT" : null;
  if (writeIntent && role === "end_user") {
    return { ok: false, code: "ROLE_BLOCKED", message: `The End User role is read-only, so ${writeIntent} is not allowed. Switch the role to Developer/Admin or ask for a SELECT-type request.` };
  }

  // ---- choose the main table ----
  let main: ParsedTable | undefined;
  if (tables.length) {
    const scored = tables.map(t => ({ t, s: scoreTable(t, scoreWords) })).sort((a, b) => b.s - a.s);
    if (scored[0].s > 0) main = scored[0].t;
    else if (tables.length === 1) main = tables[0];
  }
  let mainName = main?.name;
  if (!mainName) {
    const guess = words.find(w => !STOP.has(w) && !MEASURE_HINT.includes(w) && /^[a-z_]{3,}$/.test(w) && !/^(name|names|id)$/.test(w));
    if (tables.length === 0 && guess && QUERY_VERBS.test(text)) {
      mainName = pluralOf(guess);
      notes.push(`No schema is loaded, so the table name "${mainName}" was assumed.`);
    }
  }
  if (!mainName || (!main && tables.length > 0)) {
    return { ok: false, code: "NOT_A_QUERY", message: tables.length > 0
      ? "The rule engine could not match your request to any table in your schema. Mention a table name, for example: \"show all employees\"."
      : "The rule engine could not understand this request. Use a simple form such as \"show all employees\" or \"count orders\"." };
  }
  if (main) notes.push(`Table "${main.name}" was picked from your schema.`);

  const tbl = main;
  const colExists = (c: string) => !tbl || tbl.columns.some(x => sameName(x.name, c));
  const realCol = (c: string) => tbl?.columns.find(x => sameName(x.name, c))?.name ?? c;

  // ---- conditions ----
  const conds: string[] = [];
  const condCols: string[] = [];
  const opMap: Array<[RegExp, string]> = [
    [/greater than or equal to|at least|>=/, ">="], [/less than or equal to|at most|<=/, "<="],
    [/greater than|more than|above|over|exceeds?|zyada|>/, ">"], [/less than|below|under|fewer than|kam|</, "<"],
    [/equal to|equals?|=/, "="],
  ];
  const numRe = /([a-z_]+)\s*(?:is\s+|are\s+)?(greater than or equal to|at least|>=|greater than|more than|above|over|exceeds?|>|less than or equal to|at most|<=|less than|below|under|fewer than|<|equal to|equals?|=)\s*(-?\d+(?:\.\d+)?)/g;
  let nm: RegExpExecArray | null;
  while ((nm = numRe.exec(text)) !== null) {
    if (!colExists(nm[1])) continue;
    const op = opMap.find(([re]) => re.test(nm![2]))?.[1] || "=";
    conds.push(`${realCol(nm[1])} ${op} ${nm[3]}`);
    condCols.push(realCol(nm[1]).toLowerCase());
  }
  if (tbl) {
    const eqRe = /\b([a-z_]+)\s+(?:is|=|equals?|named|called)\s+'?([a-z0-9 .@_-]+?)'?(?=\s+(?:and|or|order|limit|group)\b|$)/g;
    let em: RegExpExecArray | null;
    while ((em = eqRe.exec(text)) !== null) {
      if (!colExists(em[1]) || /^\d+(\.\d+)?$/.test(em[2])) continue;
      conds.push(`${realCol(em[1])} = '${em[2].trim()}'`);
      condCols.push(realCol(em[1]).toLowerCase());
    }
  }
  if (conds.length) notes.push(`Conditions detected: ${conds.join(" AND ")}`);

  // ---- write statements ----
  if (writeIntent === "DELETE") {
    const where = conds.length ? conds.join(" AND ") : `${(tbl?.columns.find(c => c.primaryKey)?.name) ?? "id"} = :id`;
    if (!conds.length) notes.push("No condition was found, so a :id placeholder was used. Write the real condition before running it.");
    return { ok: true, sql: `DELETE FROM ${mainName}\nWHERE ${where};`, notes };
  }
  if (writeIntent === "UPDATE") {
    const pct = text.match(/by\s+(\d+(?:\.\d+)?)\s*%/);
    const measure = pickMeasure(tbl, text, words) ?? "column_name";
    const setPart = pct
      ? `${measure} = ${measure} * ${(1 + (/(decrease|reduce|ghata)/.test(text) ? -1 : 1) * Number(pct[1]) / 100).toFixed(4).replace(/0+$/, "").replace(/\.$/, "")}`
      : `${measure} = :new_value`;
    const condsForUpdate = conds.filter(c => !c.startsWith(`${measure} `) || !pct);
    const where = condsForUpdate.length ? condsForUpdate.join(" AND ") : `${(tbl?.columns.find(c => c.primaryKey)?.name) ?? "id"} = :id`;
    if (!condsForUpdate.length) notes.push("No condition was found, so a :id placeholder was used. Write the real condition before running it.");
    return { ok: true, sql: `UPDATE ${mainName}\nSET ${setPart}\nWHERE ${where};`, notes };
  }
  if (writeIntent === "INSERT") {
    const cols = tbl ? tbl.columns.filter(c => !(c.primaryKey && /INT|SERIAL/i.test(c.type))).map(c => c.name) : ["column1", "column2"];
    return { ok: true, sql: `INSERT INTO ${mainName} (${cols.join(", ")})\nVALUES (${cols.map(c => ":" + c).join(", ")});`, notes: [...notes, "The values are placeholders (:name); fill in the real values."] };
  }

  // ---- read statements ----
  if (!QUERY_VERBS.test(text) && !main) return { ok: false, code: "NOT_A_QUERY", message: "The rule engine could not understand this request. Try: \"show all employees\"." };

  const topN = text.match(/\b(?:top|first|limit)\s+(\d+)\b/)?.[1];
  const wantsCount = /\b(count|how many|kitne|kitni|number of|total number)\b/.test(text);
  const orderMode = !!topN || /\b(with|having)\s+(the\s+)?(highest|lowest|maximum|minimum|max|min)\b/.test(text);
  const dir = /\b(lowest|minimum|min|least|bottom|smallest|kam)\b/.test(text) ? "ASC" : "DESC";
  const aggFn = wantsCount ? "COUNT" : /\b(average|avg|mean)\b/.test(text) ? "AVG" : /\b(sum)\b|\btotal\s+(?:of\s+)?(?:salary|amount|price|sales|revenue|cost|marks|quantity)/.test(text) ? "SUM"
    : !orderMode && /\b(highest|maximum|max|largest|biggest)\b/.test(text) ? "MAX" : !orderMode && /\b(lowest|minimum|min|smallest)\b/.test(text) ? "MIN" : null;
  const measure = pickMeasure(tbl, text, words);

  // group by
  let groupCol: string | undefined;
  const gm = text.match(/\b(?:by|per|each|wise|grouped by|group by)\s+([a-z_]+)/);
  if (gm && tbl) {
    const w = gm[1];
    groupCol = tbl.columns.find(c => sameName(c.name, w))?.name
      ?? tbl.columns.find(c => c.name.toLowerCase().startsWith(w + "_") || c.name.toLowerCase() === singularOf(w))?.name;
  }

  // joins: other tables mentioned by name + the parent of the group column
  const joinTargets: ParsedTable[] = [];
  if (tbl) {
    tables.filter(t => !sameName(t.name, tbl.name) && scoreTable(t, scoreWords) >= 3).forEach(t => joinTargets.push(t));
    if (groupCol) {
      const r = rels.find(x => sameName(x.fromTable, tbl.name) && sameName(x.fromColumn, groupCol!));
      const parent = r && tables.find(t => sameName(t.name, r.toTable));
      if (parent && !joinTargets.includes(parent) && nameLikeColumns(parent).length) joinTargets.push(parent);
    }
  }

  const aliases = new Map<string, string>();
  const aliasFor = (name: string) => {
    if (!aliases.has(name)) {
      let a = name[0].toLowerCase(); let i = 2;
      while ([...aliases.values()].includes(a)) a = name[0].toLowerCase() + i++;
      aliases.set(name, a);
    }
    return aliases.get(name)!;
  };
  const joinLines: string[] = [];
  const joinedTables: ParsedTable[] = [];
  if (tbl && joinTargets.length) {
    aliasFor(tbl.name);
    for (const target of joinTargets) {
      const path = findPath(tbl.name, target.name, rels);
      if (!path || !path.length) { notes.push(`No relationship to "${target.name}" was found in the schema, so it was not joined.`); continue; }
      let cur = tbl.name;
      for (const r of path) {
        const next = sameName(r.fromTable, cur) ? r.toTable : r.fromTable;
        if (!aliases.has(next)) {
          aliasFor(next);
          joinLines.push(`JOIN ${next} ${aliases.get(next)} ON ${aliases.get(r.fromTable) ?? aliasFor(r.fromTable)}.${r.fromColumn} = ${aliases.get(r.toTable) ?? aliasFor(r.toTable)}.${r.toColumn}`);
          const nt = tables.find(t => sameName(t.name, next));
          if (nt) joinedTables.push(nt);
          notes.push(`${r.fromTable}.${r.fromColumn} → ${r.toTable}.${r.toColumn} (${r.kind === "explicit" ? "FOREIGN KEY" : "inferred from column names"}) used for the join.`);
        }
        cur = next;
      }
    }
  }
  const joined = joinLines.length > 0;
  const q = (table: string, col: string) => (joined ? `${aliases.get(table)}.${col}` : col);
  const fromClause = `FROM ${mainName}${joined ? " " + aliasFor(mainName) : ""}${joinLines.length ? "\n" + joinLines.join("\n") : ""}`;
  const whereClause = conds.length ? `\nWHERE ${conds.map(c => (joined && tbl ? `${aliases.get(tbl.name)}.${c}` : c)).join(" AND ")}` : "";
  const limitClause = topN ? `\n${dialectLimit(dialect, topN)}` : "";

  // select list
  const colsFor = (t: ParsedTable | undefined, fallbackNames: boolean): string[] => {
    if (!t) return [];
    const m = mentionedColumns(t, text, words);
    if (m.length) return m;
    return fallbackNames ? nameLikeColumns(t) : [];
  };

  // aggregation / count / group by
  if (aggFn || (groupCol && wantsCount)) {
    const fn = aggFn || "COUNT";
    const target = fn === "COUNT" ? "*" : (measure ? q(mainName, measure) : "column_name");
    if (fn !== "COUNT" && !measure) notes.push("No numeric column could be detected: replace \"column_name\" with your column.");
    const alias = fn === "COUNT" ? "total" : `${fn.toLowerCase()}_${measure ?? "value"}`;
    if (groupCol && tbl) {
      const parent = joinedTables.find(p => rels.some(r => sameName(r.fromTable, tbl.name) && sameName(r.fromColumn, groupCol!) && sameName(r.toTable, p.name)));
      const pName = parent ? nameLikeColumns(parent)[0] : undefined;
      const rel = parent && rels.find(r => sameName(r.fromTable, tbl.name) && sameName(r.fromColumn, groupCol!) && sameName(r.toTable, parent.name));
      const groupExprs = parent && pName && rel ? [`${aliases.get(parent.name)}.${rel.toColumn}`, `${aliases.get(parent.name)}.${pName}`] : [q(tbl.name, groupCol)];
      const selectExprs = parent && pName ? [`${aliases.get(parent.name)}.${pName}`] : groupExprs;
      return { ok: true, sql: `SELECT ${selectExprs.join(", ")}, ${fn}(${target}) AS ${alias}\n${fromClause}${whereClause}\nGROUP BY ${groupExprs.join(", ")}\nORDER BY ${alias} DESC${limitClause};`, notes };
    }
    return { ok: true, sql: `SELECT ${fn}(${target}) AS ${alias}\n${fromClause}${whereClause};`, notes };
  }

  // plain select (optionally ordered / top N)
  let selectCols: string[] = [];
  if (tbl) {
    const own = colsFor(tbl, false);
    const helperOnly = new Set([...(measure ? [measure.toLowerCase()] : []), ...condCols]);
    const explicit = own.filter(c => !helperOnly.has(c.toLowerCase()));
    const ident = nameLikeColumns(tbl).length ? nameLikeColumns(tbl) : tbl.columns.slice(0, 3).map(c => c.name);
    const mainCols = explicit.length ? own : own.length ? [...ident, ...own] : (joined ? ident : tbl.columns.map(c => c.name).slice(0, 8));
    selectCols = mainCols.map(c => q(tbl.name, c));
    joinedTables.forEach(jt => colsFor(jt, true).forEach(c => selectCols.push(`${aliases.get(jt.name)}.${c}`)));
    if (measure && orderMode && !mainCols.some(c => sameName(c, measure))) selectCols.push(q(tbl.name, measure));
  } else selectCols = ["*"];
  if (!selectCols.length) selectCols = ["*"];
  const orderCol = orderMode ? (measure ? q(mainName, measure) : tbl ? q(tbl.name, tbl.columns[0].name) : "id") : null;
  if (!topN && !orderMode && !conds.length && !joined) {
    notes.push("No condition was given, so the result is capped at 100 rows.");
    return { ok: true, sql: `SELECT ${selectCols.join(", ")}\n${fromClause}\n${dialectLimit(dialect, 100)};`, notes };
  }
  const lim = topN ?? (orderMode ? "1" : null);
  return { ok: true, sql: `SELECT ${selectCols.join(", ")}\n${fromClause}${whereClause}${orderCol ? `\nORDER BY ${orderCol} ${dir}` : ""}${lim ? `\n${dialectLimit(dialect, lim)}` : ""};`, notes };
}

/** Backwards-compatible helper: returns SQL text only. */
export function generateNLSQL(nl: string, role: string, schema?: string): string {
  const r = generateRuleBasedSQL(nl, role, schema);
  return r.ok ? r.sql : `-- ${r.message}`;
}

export function generateRestAPI(sql: string, dialect: string): { express: string; fastapi: string } {
  void dialect;
  const isSelect = /^\s*(SELECT|WITH)/i.test(sql);
  const isInsert = /^\s*INSERT/i.test(sql);
  const isUpdate = /^\s*UPDATE/i.test(sql);
  const method = isSelect ? "get" : isInsert ? "post" : isUpdate ? "put" : "delete";
  const path = isSelect ? "/api/data" : isInsert ? "/api/data" : "/api/data/:id";

  const express = `// Express.js Route
const express = require('express');
const router = express.Router();

router.${method}('${path}', async (req, res) => {
  try {
    const query = \`${sql.replace(/`/g, "\\`")}\`;
    const result = await db.${isSelect ? "query" : "run"}(query${isSelect ? "" : ", [req.body]"});
    res.json({ success: true, data: result${isSelect ? ".rows" : ""} });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

module.exports = router;`;

  const fastapi = `# FastAPI Route
from fastapi import APIRouter, Depends, HTTPException
from database import get_db

router = APIRouter()

@router.${method}("${path.replace(":id", "{id}")}")
async def execute_query(db = Depends(get_db)):
    try:
        query = """${sql}"""
        result = await db.${isSelect ? "fetch_all" : "execute"}(query)
        return {"success": True, "data": result}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))`;

  return { express, fastapi };
}
