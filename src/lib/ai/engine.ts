import { callAI, detectProvider, describeAIError, getGroqModel } from "./provider";
import { analyzeSQL, estimateAfter, generateRestAPI, generateRuleBasedSQL, Warning } from "../sql/rules";
import { parseSQLSchema, getRelationships, schemaToPrompt, ParsedTable } from "../sql/schema-parser";
import { analyzeSensitivity, normalizeRole, stripSQL, validateAgainstSchema, Sensitivity } from "../sql/safety";
import { checkDialect, dialectPromptRules, normalizeDialect, beginTransaction, DIALECT_LABEL } from "../sql/dialect";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
export interface Notice { type: "info" | "warning" | "danger"; title: string; message: string }
export interface Verdict { status: "ready" | "check" | "danger" | "blocked"; label: string; reasons: string[] }

export interface QueryResult {
  rawSQL: string;
  optimizedSQL: string;
  explanation: string;
  englishExplanation: string;
  hindiExplanation: string;
  health: { performance: number; security: number; readability: number; optimization: number; overall: number };
  complexity: { score: number; rating: string; joins: number; subqueries: number; aggregations: number; nesting: number };
  warnings: Array<{ type: string; message: string; severity: string; fix?: string }>;
  indexes: Array<{ column: string; table: string; reason: string; confidence: number; estimatedBenefit: string; sql: string }>;
  playground: { before: { executionCost: number; memoryMB: number; estimatedRows: number }; after: { executionCost: number; memoryMB: number; estimatedRows: number }; improvements: string[] };
  restAPI: { express: string; fastapi: string };
  executionPlan: Array<{ step: string; type: string; cost: number; rows: number; detail: string }>;
  alternatives: Array<{ label: string; sql: string; tradeoff: string }>;
  aiProvider: string;
  aiModel?: string;
  productionReady: boolean;
  productionIssues: string[];
  creditsUsed: number;
  verdict: Verdict;
  notices: Notice[];
  sensitivity: Sensitivity;
  schemaProvided: boolean;
  usedFallback: boolean;
  request: { input: string; mode: "nl" | "sql"; dialect: string; role: string };
}

export type InvalidCode = "EMPTY" | "NOT_A_QUERY" | "NOT_SQL" | "WRONG_MODE" | "SCHEMA_MISMATCH" | "ROLE_BLOCKED";

/** Thrown for input that is not a valid request (greetings, random text, ...). The API turns it into a friendly message. */
export class InvalidInputError extends Error {
  code: InvalidCode;
  title: string;
  hint?: string;
  constructor(code: InvalidCode, title: string, message: string, hint?: string) {
    super(message);
    this.code = code;
    this.title = title;
    this.hint = hint;
  }
}

// ---------------------------------------------------------------------------
// Input validation (runs BEFORE any AI call, so greetings never cost credits)
// ---------------------------------------------------------------------------
const GREETING = /^(hi+|hello+|hey+|helo+|hola|yo|sup|namaste|namaskar|good\s+(morning|afternoon|evening|night)|thanks?|thank\s+you|thx|ok(ay)?|test(ing)?|bye|who\s+are\s+you|what'?s\s+up|how\s+are\s+you|kya\s+haal.*|kaise\s+ho.*)\W*$/i;
const SQL_START = /^\s*\(?\s*(WITH|SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE|EXPLAIN|MERGE|REPLACE|GRANT|REVOKE|SHOW|DESCRIBE|DESC|PRAGMA|CALL|EXEC|VALUES)\b/i;
const NL_EXAMPLES = "Example: \"show top 5 employees by salary\" or \"count orders by status\".";

export function precheckInput(input: string, mode: "nl" | "sql"): void {
  const t = input.trim();
  if (!t) throw new InvalidInputError("EMPTY", "Input is empty", "Type something first: a description of the data you want, or a SQL statement.");
  const noComments = t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/--[^\n]*/g, "").trim();
  if (mode === "sql") {
    if (!SQL_START.test(noComments)) {
            throw new InvalidInputError("NOT_SQL", "This doesn't look like valid SQL", "Raw SQL mode needs a SQL statement (SELECT, INSERT, UPDATE, DELETE ...). To describe what you want in plain language, switch to Natural Language mode.", "Example: SELECT first_name, salary FROM employees WHERE salary > 50000;");
    }
    return;
  }
  if (GREETING.test(t) || t.length < 3 || !/[a-z0-9]/i.test(t)) {
        throw new InvalidInputError("NOT_A_QUERY", "This is not a database request", `I generate SQL from requests about your data. A greeting or random text cannot be turned into a query. Describe the data you want. ${NL_EXAMPLES}`);
  }
  if (/^\s*(select|insert\s+into|update|delete\s+from|drop|alter|truncate|create\s+table)\b[\s\S]*/i.test(noComments) && /\b(from|into|set|table|values)\b/i.test(noComments)) {
        throw new InvalidInputError("WRONG_MODE", "This looks like SQL, not plain language", "You typed a SQL statement. Switch to Raw SQL mode (top bar) to analyze and optimize it.");
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const clean = (t: string) => t.replace(/```sql\n?/gi, "").replace(/```\n?/g, "").trim();
const firstKeyword = (sql: string) => (stripSQL(sql).trim().match(/^\(?\s*(\w+)/)?.[1] || "").toUpperCase();
const normalizeSQL = (sql: string) => sql.replace(/\s+/g, " ").replace(/;\s*$/, "").trim().toLowerCase();

function extractSQL(text: string): string | null {
  const t = clean(text);
  if (/^\s*(WITH|SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE|MERGE|REPLACE)\b/i.test(t)) return t;
  const idx = t.search(/\b(WITH|SELECT|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b/i);
  return idx >= 0 ? t.slice(idx).trim() : null;
}

function roleText(role: string) {
  return role === "admin" ? "All SQL operations allowed (SELECT, INSERT, UPDATE, DELETE, ALTER, CREATE, DROP)"
    : role === "developer" ? "Only DML allowed (SELECT, INSERT, UPDATE, DELETE). DDL such as DROP/ALTER/TRUNCATE/CREATE is NOT allowed"
    : "Only SELECT allowed (read-only user)";
}

// ---------------------------------------------------------------------------
// Main entry
// ---------------------------------------------------------------------------
export async function processQuery(
  input: string, mode: "nl" | "sql", dialect: string, role: string, schema?: string
): Promise<QueryResult> {
  input = input.replace(/\0/g, "").slice(0, 10000);
  precheckInput(input, mode);
  const dialectId = normalizeDialect(dialect);
  dialect = dialectId;
  role = normalizeRole(role);

  const provider = await detectProvider();
  let activeProvider: string = provider;
  let aiModel: string | undefined = provider === "groq" ? getGroqModel() : provider === "ollama" ? (process.env.OLLAMA_MODEL || "llama3.3") : undefined;
  let usedFallback = false;
  let fallbackReason = "";
  let creditsUsed = 0;
  const extraNotices: Notice[] = [];

  const schemaText = (schema || "").slice(0, 100000);
  const tables: ParsedTable[] = schemaText.trim() ? parseSQLSchema(schemaText) : [];
  const schemaProvided = tables.length > 0;
  if (schemaText.trim() && !schemaProvided) {
        extraNotices.push({ type: "warning", title: "Schema could not be parsed", message: "No CREATE TABLE statement was found in the schema, so schema-based checks are off. Paste valid CREATE TABLE statements in the Schema tab." });
  }
  const rels = getRelationships(tables);
  const schemaCtx = schemaProvided ? `\nDATABASE SCHEMA (the ONLY tables/columns that exist):\n${schemaToPrompt(tables, rels)}\n` : "";

  // ---- Step 1: obtain the SQL ----
  let rawSQL = "";
  if (mode === "sql") {
    rawSQL = input.trim();
  } else {
    const sysPrompt = `You are an expert SQL developer. Convert the user's request into ONE ${DIALECT_LABEL[dialectId]} SQL statement.
Role permissions: ${roleText(role)}.
SQL dialect rules: ${dialectPromptRules(dialectId)}
${schemaCtx}
STRICT RULES:
1. Output ONLY the SQL statement: no explanation, no markdown, no backticks. The only exceptions are the special replies in rules 2, 3 and 4.
2. If the request is NOT about reading or changing data in a database (greetings, small talk, random text, general knowledge, unrelated coding help), reply with exactly: NOT_A_QUERY
3. ${schemaProvided
      ? "Use ONLY the tables and columns listed in the schema, spelled exactly as listed. NEVER invent a table or column. Join tables using the listed relationships. If the request needs a table/column that is not in the schema, reply with exactly: SCHEMA_MISMATCH: <what is missing>"
      : "No schema is available, so use sensible assumed names (snake_case, plural table names)."}
4. If the request needs an operation the role does not allow, reply with exactly: ROLE_BLOCKED: <short reason>
5. Use explicit column names instead of SELECT *. UPDATE/DELETE must always have a WHERE condition (use a placeholder like :id if the user gave none).
6. The request may be in English, Hindi or Hinglish.`;

    const generateWithAI = async (userPrompt: string) => {
      const res = await callAI(userPrompt, sysPrompt);
      creditsUsed += 1;
      aiModel = res.model || aiModel;
      const text = res.text.trim();
            if (/^NOT_A_QUERY/i.test(text)) throw new InvalidInputError("NOT_A_QUERY", "This is not a database request", `No SQL can be built from this input. Describe the data you want. ${NL_EXAMPLES}`);
      const mism = text.match(/^SCHEMA_MISMATCH\s*:?\s*([\s\S]*)/i);
            if (mism) throw new InvalidInputError("SCHEMA_MISMATCH", "Not found in your schema", mism[1].trim().slice(0, 300) || "The tables or columns this request needs do not exist in your schema.", "Check the Schema tab for the available tables and columns, then rephrase the request using those names.");
      const rb = text.match(/^ROLE_BLOCKED\s*:?\s*([\s\S]*)/i);
            if (rb) throw new InvalidInputError("ROLE_BLOCKED", "Not allowed for this role", rb[1].trim().slice(0, 300) || "This role is not allowed to run that operation.", "Switch the role in the top bar if this is intended.");
      const sql = extractSQL(text);
      if (!sql) throw new Error("AI returned empty SQL");
      return sql;
    };

    try {
      if (provider === "rules") throw new Error("No AI provider configured");
      rawSQL = await generateWithAI(`Request: ${input}`);
      const problemsOf = (sql: string) => {
        const out: string[] = [];
        if (schemaProvided) {
          const v = validateAgainstSchema(sql, tables);
          v.missingTables.forEach(t => out.push(`table "${t}" does not exist in the schema`));
          v.missingColumns.forEach(c => out.push(`column "${c}" does not exist in the schema`));
        }
        checkDialect(sql, dialectId).forEach(d => out.push(`${d.message}. Fix: ${d.fix}`));
        return out;
      };
      const problems = problemsOf(rawSQL);
      if (problems.length) {
        // one self-correction attempt, telling the model exactly what it got wrong
        try {
          rawSQL = await generateWithAI(`Request: ${input}\n\nYour previous SQL was:\n${rawSQL}\n\nProblems found:\n- ${problems.join("\n- ")}\n\nRewrite it to fix every problem (use ONLY the schema and ${DIALECT_LABEL[dialectId]} syntax), or reply SCHEMA_MISMATCH if that is impossible.`);
        } catch (e) {
          if (e instanceof InvalidInputError) throw e;
        }
      }
    } catch (e) {
      if (e instanceof InvalidInputError) throw e;
      usedFallback = true;
            fallbackReason = provider === "rules" ? "no AI provider is configured (GROQ_API_KEY is missing)" : describeAIError(e);
      activeProvider = "rules";
      aiModel = undefined;
      const rule = generateRuleBasedSQL(input, role, schemaText, dialectId);
      if (!rule.ok) {
                throw new InvalidInputError(rule.code, rule.code === "ROLE_BLOCKED" ? "Not allowed for this role" : "Could not understand the request",
                    `${rule.message}\n\n(The AI was unavailable: ${fallbackReason}.)`);
      }
      rawSQL = rule.sql;
      rule.notes.forEach(n => extraNotices.push({ type: "info", title: "Rule engine note", message: n }));
    }
  }
    if (!rawSQL) throw new InvalidInputError("NOT_A_QUERY", "Could not generate SQL", "No SQL could be produced from this request. Add a few more details.");

  // ---- Step 2: deterministic analysis, safety and schema validation ----
  const analysis = analyzeSQL(rawSQL, tables);
  const sens = analyzeSensitivity(rawSQL, role);
  const rawCheck = validateAgainstSchema(rawSQL, tables);

  const warnings: Warning[] = analysis.warnings.filter(w => !(w.type === "no_where" && sens.level === "critical"));
  const sevOf = (l: Sensitivity["level"]): Warning["severity"] => (l === "critical" ? "critical" : l === "high" ? "high" : "medium");
  sens.reasons.forEach(r => warnings.unshift({ type: "sensitive_operation", message: r, severity: sevOf(sens.level), fix: sens.previewSQL ? "Preview the affected rows with a SELECT first" : "Test on a copy / inside a transaction" }));
  if (sens.blockedByRole && sens.roleMessage) warnings.unshift({ type: "role_blocked", message: sens.roleMessage, severity: "critical", fix: "Change the role or use a SELECT query" });
    rawCheck.missingTables.forEach(t => warnings.push({ type: "schema_mismatch", message: `Table "${t}" does not exist in your schema`, severity: "high", fix: "Use a table name from your schema" }));
    rawCheck.missingColumns.forEach(c => warnings.push({ type: "schema_mismatch", message: `Column "${c}" does not exist in your schema`, severity: "high", fix: "Use a column that exists in that table" }));
  const dialectIssues = checkDialect(rawSQL, dialectId);
  dialectIssues.forEach(d => warnings.push({ type: "dialect_incompatible", message: d.message, severity: "medium", fix: d.fix }));
  const schemaIssues = [...rawCheck.missingTables, ...rawCheck.missingColumns];

  // ---- Step 3: AI explanations + optimization ----
  let englishExplanation = "";
  let hindiExplanation = "";
  let optimizedSQL = analysis.optimized || rawSQL;
  let improvements = [...analysis.improvements];
  const sensNote = sens.level !== "none" ? ` This statement modifies data (${sens.operations.join(", ")}): start the "Things to watch" section with the exact risk.` : "";

  if (provider !== "rules" && !(mode === "nl" && usedFallback)) {
    const [engRes, hindiRes, optRes] = await Promise.allSettled([
      callAI(
        `Explain this ${dialect} query for a beginner.${sensNote}\n\nSQL:\n${rawSQL}`,
        `You are a patient SQL teacher. Use EXACTLY this markdown structure and nothing else (no intro, no outro, do not repeat the SQL):
## Summary
(1-2 plain sentences: what the query does)
## Step by step
(a numbered list, one line per clause that is actually present, e.g. "1. **FROM employees** — start with every row of employees")
## Result
(what rows/columns come back, or what changes in the data)
## Things to watch
(bullet list of risks, performance or correctness issues; write "- None" if there are none)
${schemaCtx}`
      ),
      callAI(
        `Is ${dialect} query ko Hinglish (Roman script) me samjhao.${sensNote}\n\nSQL:\n${rawSQL}`,
        `Aap ek friendly SQL teacher ho. Simple Hinglish me, SQL keywords English me rakho. Exactly ye markdown format use karo, koi extra intro/outro nahi:
## Short me
(1-2 chhote sentences)
## Step by step
(numbered list, har clause ke liye ek line)
## Dhyan rakho
(bullet list me risk ya galtiyan; kuch na ho to "- Koi issue nahi")`
      ),
      callAI(
        `Optimize this ${dialect} query WITHOUT changing what it returns or modifies. Known issues: ${warnings.map(w => w.message).join("; ") || "none"}\n\nSQL:\n${rawSQL}`,
        `You are a SQL optimization expert. Return ONLY the improved SQL, no markdown, no explanation. Keep the same statement type, keep every WHERE condition, and never invent tables or columns.${schemaCtx}\nIf nothing can be improved, return the original SQL unchanged.`
      ),
    ]);

    const failures = [engRes, hindiRes, optRes].filter(r => r.status === "rejected") as PromiseRejectedResult[];
    if (engRes.status === "fulfilled") { englishExplanation = engRes.value.text; creditsUsed += 1; aiModel = engRes.value.model || aiModel; }
    if (hindiRes.status === "fulfilled") { hindiExplanation = hindiRes.value.text; creditsUsed += 1; }
    if (optRes.status === "fulfilled") {
      creditsUsed += 1;
      const aiOpt = extractSQL(optRes.value.text);
      if (aiOpt && aiOpt.length > 10) {
        const v = validateAgainstSchema(aiOpt, tables);
        const noNewProblems = v.missingTables.every(t => rawCheck.missingTables.includes(t)) && v.missingColumns.every(c => rawCheck.missingColumns.includes(c));
        const sameType = firstKeyword(aiOpt) === firstKeyword(rawSQL);
        const keepsWhere = !/\bWHERE\b/i.test(stripSQL(rawSQL)) || /\bWHERE\b/i.test(stripSQL(aiOpt));
        if (noNewProblems && sameType && keepsWhere && normalizeSQL(aiOpt) !== normalizeSQL(rawSQL)) {
          optimizedSQL = aiOpt;
          const fixed = Array.from(new Set(analysis.warnings.map(w => w.message))).slice(0, 3);
          improvements = improvements.length ? improvements : [fixed.length ? `AI rewrite addresses: ${fixed.join("; ")}` : "AI rewrote the query for readability"];
        }
      }
    }
    if (failures.length === 3) {
      usedFallback = true;
      fallbackReason = describeAIError(failures[0].reason);
      activeProvider = "rules";
    }
  } else if (provider === "rules" && mode === "sql") {
    usedFallback = true;
        fallbackReason = "no AI provider is configured (GROQ_API_KEY is missing)";
    activeProvider = "rules";
  }

  if (!englishExplanation) englishExplanation = generateEnglishExplanation(rawSQL, analysis.warnings, sens, tables);
  if (!hindiExplanation) hindiExplanation = generateHindiExplanation(rawSQL, sens);
  if (normalizeSQL(optimizedSQL) === normalizeSQL(rawSQL)) improvements = [];

  const after = estimateAfter(analysis.before, improvements.length);
  const executionPlan = generateExecutionPlan(rawSQL, analysis.before, after);
  const alternatives = generateAlternatives(rawSQL, dialect, analysis.indexes.map(i => i.sql), sens);
  const restAPI = generateRestAPI(rawSQL, dialect);

  // ---- Step 4: health adjustment, notices and verdict ----
  const health = { ...analysis.health };
  const secCap = sens.level === "critical" ? 20 : sens.level === "high" ? 50 : sens.level === "medium" ? 75 : 100;
  health.security = Math.min(health.security, schemaIssues.length ? Math.min(secCap, 60) : secCap);
  if (sens.blockedByRole) health.security = Math.min(health.security, 10);
  health.overall = Math.round((health.performance + health.security + health.readability + health.optimization) / 4);

  const notices: Notice[] = [];
    if (sens.blockedByRole && sens.roleMessage) notices.push({ type: "danger", title: "Blocked for this role", message: sens.roleMessage });
  if (sens.level === "critical" || sens.level === "high") {
        notices.push({ type: "danger", title: `Sensitive operation: ${sens.operations.join(", ")}`, message: `${sens.reasons.join(" ")} Follow the safety checklist before running it.` });
  } else if (sens.level === "medium") {
        notices.push({ type: "warning", title: `This changes data: ${sens.operations.join(", ")}`, message: sens.reasons.join(" ") });
  }
  if (usedFallback) {
        notices.push({ type: "warning", title: "Rule-based mode (AI not used)", message: `The AI was unavailable (${fallbackReason}). ${mode === "nl" ? "This query was built by the rule engine from simple patterns" : "The explanation and optimization are rule-based"}: verify the table and column names and the logic before running it (checking required).` });
  }
  if (mode === "nl" && !schemaProvided) {
        notices.push({ type: "warning", title: "Generated without a schema", message: "Table and column names are assumed (made up). Your database may use different names, so this query may not work as-is. Load your schema in the Schema tab and generate again." });
  } else if (mode === "sql" && !schemaProvided) {
        notices.push({ type: "info", title: "No schema loaded", message: "Table/column validation and index suggestions are limited. Load your schema to verify names." });
  }
  if (schemaIssues.length) {
        notices.push({ type: "danger", title: "Does not match your schema", message: `Not found in your schema: ${schemaIssues.join(", ")}. The query will fail if you run it.` });
  } else if (schemaProvided) {
        notices.push({ type: "info", title: "Verified against your schema", message: `The query's tables and columns were checked against your schema (${tables.length} tables).` });
  }
  if (dialectIssues.length) {
    notices.push({ type: "warning", title: `May not run on ${DIALECT_LABEL[dialectId]}`, message: `${dialectIssues.slice(0, 3).map(d => d.message.replace(/ \(selected dialect:[^)]*\)/, "")).join("; ")}. Fix: ${dialectIssues[0].fix}.` });
  }
  notices.push(...extraNotices);

  const critHigh = warnings.filter(w => (w.severity === "critical" || w.severity === "high") && w.type !== "sensitive_operation" && w.type !== "role_blocked" && w.type !== "schema_mismatch");
  const reasons: string[] = [];
  let status: Verdict["status"] = "ready";
  if (sens.blockedByRole) { status = "blocked"; reasons.push(sens.roleMessage || "Not allowed for this role"); }
  else if (sens.level === "critical" || sens.level === "high") { status = "danger"; reasons.push(...sens.reasons.slice(0, 2)); }
  if (status === "ready" || status === "danger") {
    if (schemaIssues.length) { if (status === "ready") status = "check"; reasons.push(`Not found in schema: ${schemaIssues.slice(0, 3).join(", ")}`); }
    if (dialectIssues.length) { if (status === "ready") status = "check"; reasons.push(`Uses syntax that ${DIALECT_LABEL[dialectId]} does not support`); }
    if (usedFallback) { if (status === "ready") status = "check"; reasons.push("Rule-based output, checking required"); }
    if (mode === "nl" && !schemaProvided) { if (status === "ready") status = "check"; reasons.push("No schema loaded, so names are assumed"); }
    if (sens.level === "medium") { if (status === "ready") status = "check"; reasons.push("The query inserts or changes data"); }
    if (critHigh.length) { if (status === "ready") status = "check"; reasons.push(critHigh[0].message); }
  }
  const labels: Record<Verdict["status"], string> = { ready: "Production Ready", check: "Check Required", danger: "Sensitive — Review Before Running", blocked: "Blocked for This Role" };
  const verdict: Verdict = { status, label: labels[status], reasons: Array.from(new Set(reasons)) };

  return {
    rawSQL,
    optimizedSQL,
    explanation: englishExplanation,
    englishExplanation,
    hindiExplanation,
    health,
    complexity: analysis.complexity,
    warnings,
    indexes: analysis.indexes,
    playground: { before: analysis.before, after, improvements },
    restAPI,
    executionPlan,
    alternatives,
    aiProvider: activeProvider,
    aiModel,
    productionReady: status === "ready",
    productionIssues: verdict.reasons,
    creditsUsed,
    verdict,
    notices,
    sensitivity: sens,
    schemaProvided,
    usedFallback,
    request: { input, mode, dialect, role },
  };
}

// ---------------------------------------------------------------------------
// Rule-based explanations (used when the AI is unavailable)
// ---------------------------------------------------------------------------
function generateEnglishExplanation(sql: string, warnings: Array<{ message: string; severity?: string; fix?: string }>, sens: Sensitivity, tables: ParsedTable[]): string {
  const s = stripSQL(sql);
  const kind = firstKeyword(sql);
  const from = s.match(/\b(?:FROM|UPDATE|INTO)\s+[`"]?(\w+)[`"]?/i)?.[1];
  const known = from && tables.find(t => t.name.toLowerCase() === from.toLowerCase());
  const joins = Array.from(s.matchAll(/\b(?:INNER|LEFT|RIGHT|FULL|CROSS)?\s*JOIN\s+[`"]?(\w+)[`"]?(?:\s+(?:AS\s+)?\w+)?\s+ON\s+([\w.]+\s*=\s*[\w.]+)/gi));
  const steps: string[] = [];
  let n = 1;
  if (kind === "SELECT" || kind === "WITH") {
    const cols = s.match(/SELECT\s+(?:DISTINCT\s+)?([\s\S]+?)\s+FROM/i)?.[1]?.replace(/\s+/g, " ").trim();
    if (from) steps.push(`${n++}. **FROM ${from}** — start with the rows of \`${from}\`${known ? ` (${known.columns.length} columns in your schema)` : ""}.`);
    joins.forEach(j => steps.push(`${n++}. **JOIN ${j[1]}** — attach matching rows where \`${j[2].replace(/\s+/g, " ")}\`.`));
    const where = s.match(/\bWHERE\s+([\s\S]+?)(?=\bGROUP\s+BY\b|\bORDER\s+BY\b|\bLIMIT\b|\bHAVING\b|;|$)/i)?.[1]?.trim();
    if (where) steps.push(`${n++}. **WHERE** — keep only rows where \`${where.replace(/\s+/g, " ").slice(0, 120)}\`.`);
    const gb = s.match(/\bGROUP\s+BY\s+([\s\S]+?)(?=\bHAVING\b|\bORDER\s+BY\b|\bLIMIT\b|;|$)/i)?.[1]?.trim();
    if (gb) steps.push(`${n++}. **GROUP BY ${gb.replace(/\s+/g, " ")}** — combine rows with the same value and calculate aggregates (COUNT, SUM, AVG ...).`);
    if (/\bHAVING\b/i.test(s)) steps.push(`${n++}. **HAVING** — filter the groups after aggregation.`);
    if (cols) steps.push(`${n++}. **SELECT ${cols === "*" ? "*" : cols.slice(0, 80)}** — ${cols === "*" ? "return every column." : "return only these columns/expressions."}`);
    const ob = s.match(/\bORDER\s+BY\s+([\s\S]+?)(?=\bLIMIT\b|;|$)/i)?.[1]?.trim();
    if (ob) steps.push(`${n++}. **ORDER BY ${ob.replace(/\s+/g, " ")}** — sort the result.`);
    const lim = s.match(/\bLIMIT\s+(\d+)/i)?.[1];
    if (lim) steps.push(`${n++}. **LIMIT ${lim}** — return at most ${lim} rows.`);
  } else if (kind === "UPDATE") {
    steps.push(`${n++}. **UPDATE ${from ?? "table"}** — change existing rows.`);
    steps.push(`${n++}. **SET** — assign the new values: \`${(s.match(/\bSET\s+([\s\S]+?)(?=\bWHERE\b|;|$)/i)?.[1] || "").replace(/\s+/g, " ").trim().slice(0, 100)}\`.`);
    steps.push(`${n++}. **WHERE** — ${/\bWHERE\b/i.test(s) ? "only rows matching the condition are changed." : "missing, so EVERY row would change."}`);
  } else if (kind === "DELETE") {
    steps.push(`${n++}. **DELETE FROM ${from ?? "table"}** — remove rows.`);
    steps.push(`${n++}. **WHERE** — ${/\bWHERE\b/i.test(s) ? "only rows matching the condition are removed." : "missing, so EVERY row would be removed."}`);
  } else if (kind === "INSERT") {
    steps.push(`${n++}. **INSERT INTO ${from ?? "table"}** — add new row(s) with the listed values.`);
  } else {
    steps.push(`${n++}. **${kind || "Statement"}** — a ${kind ? kind.toLowerCase() : "SQL"} statement${from ? ` on \`${from}\`` : ""}.`);
  }

  const summary = kind === "SELECT" || kind === "WITH" ? `Reads data${from ? ` from \`${from}\`` : ""}${joins.length ? ` and combines it with ${joins.map(j => `\`${j[1]}\``).join(", ")}` : ""} without changing anything.`
    : kind === "UPDATE" ? `Changes existing data in \`${from ?? "a table"}\`.`
    : kind === "DELETE" ? `Permanently removes rows from \`${from ?? "a table"}\`.`
    : kind === "INSERT" ? `Adds new rows to \`${from ?? "a table"}\`.`
    : `Runs a ${kind.toLowerCase()} statement.`;
  const result = kind === "SELECT" || kind === "WITH" ? "A result set (rows and columns) is returned; the stored data is not modified."
    : kind === "INSERT" ? "New row(s) are stored; the number of inserted rows is reported." : "The number of affected rows is reported and the stored data changes.";

  const watch = [
    ...sens.reasons,
    ...warnings.map(w => `${w.message}${w.fix ? ` (Fix: ${w.fix})` : ""}`),
  ];
  return ["## Summary", summary, "## Step by step", steps.join("\n"), "## Result", result, "## Things to watch", (watch.length ? watch.map(w => `- ${w}`) : ["- None — no major issues detected."]).join("\n")].join("\n\n");
}

function generateHindiExplanation(sql: string, sens: Sensitivity): string {
  const s = stripSQL(sql);
  const kind = firstKeyword(sql);
  const from = s.match(/\b(?:FROM|UPDATE|INTO)\s+[`"]?(\w+)[`"]?/i)?.[1];
  const steps: string[] = [];
  if (from) steps.push(`**${from}** table se data liya ja raha hai.`);
  if (/\bJOIN\b/i.test(s)) steps.push("**JOIN** se doosre table ka related data jod diya gaya hai.");
  if (/\bWHERE\b/i.test(s)) steps.push("**WHERE** sirf condition match karne wali rows rakhta hai.");
  if (/\bGROUP\s+BY\b/i.test(s)) steps.push("**GROUP BY** same value wali rows ko ek group me karke COUNT/SUM/AVG nikalta hai.");
  if (/\bORDER\s+BY\b/i.test(s)) steps.push("**ORDER BY** result ko sort karta hai.");
  const lim = s.match(/\bLIMIT\s+(\d+)/i)?.[1];
  if (lim) steps.push(`**LIMIT ${lim}** se sirf ${lim} rows aayengi.`);
  const short = kind === "UPDATE" ? "Ye query table ka purana data **badal** deti hai."
    : kind === "DELETE" ? "Ye query table ki rows **hamesha ke liye hata** deti hai."
    : kind === "INSERT" ? "Ye query table me **nayi row** add karti hai."
    : kind === "SELECT" || kind === "WITH" ? "Ye query database se data **padhti** hai, kuch change nahi karti."
    : `Ye ek ${kind} statement hai.`;
  const watch = sens.level !== "none" ? sens.reasons.map(r => `- ⚠️ ${r}`) : ["- Koi bada issue nahi mila."];
  return ["## Short me", short, "## Step by step", steps.map((x, i) => `${i + 1}. ${x}`).join("\n") || "1. Query seedhi hai.", "## Dhyan rakho", watch.join("\n")].join("\n\n");
}

function generateExecutionPlan(sql: string, before: { executionCost: number; estimatedRows: number }, after: { estimatedRows: number }) {
  const steps: Array<{ step: string; type: string; cost: number; rows: number; detail: string }> = [];
  let stepNum = 1;
  const s = stripSQL(sql);
  const tables = (s.match(/\b(?:FROM|JOIN)\s+[`"]?(\w+)[`"]?/gi) || []).map(m => m.split(/\s+/).pop()?.replace(/[`"]/g, "") || "");
  tables.forEach(t => steps.push({ step: `Step ${stepNum++}`, type: "Table Scan", cost: Math.round(before.executionCost * 0.4), rows: Math.round(before.estimatedRows / Math.max(tables.length, 1)), detail: `Read rows of \`${t}\` (an index would avoid a full scan)` }));
  if (/\bWHERE\b/i.test(s)) steps.push({ step: `Step ${stepNum++}`, type: "Filter", cost: Math.round(before.executionCost * 0.15), rows: Math.round(before.estimatedRows * 0.3), detail: "Apply WHERE conditions" });
  if (/\bJOIN\b/i.test(s)) steps.push({ step: `Step ${stepNum++}`, type: "Hash Join", cost: Math.round(before.executionCost * 0.25), rows: Math.round(before.estimatedRows * 0.6), detail: "Join tables on matching keys" });
  if (/\bGROUP\s+BY\b/i.test(s)) steps.push({ step: `Step ${stepNum++}`, type: "Aggregate", cost: 8, rows: Math.round(before.estimatedRows * 0.1), detail: "Group and aggregate results" });
  if (/\bORDER\s+BY\b/i.test(s)) steps.push({ step: `Step ${stepNum++}`, type: "Sort", cost: 12, rows: before.estimatedRows, detail: "Sort result set" });
  if (/\bLIMIT\b/i.test(s)) steps.push({ step: `Step ${stepNum++}`, type: "Limit", cost: 1, rows: parseInt(s.match(/LIMIT\s+(\d+)/i)?.[1] || "100"), detail: "Apply row limit" });
  steps.push({ step: `Step ${stepNum}`, type: "Output", cost: 2, rows: after.estimatedRows, detail: "Return results to client" });
  return steps.length > 1 ? steps : [
    { step: "Step 1", type: "Sequential Scan", cost: before.executionCost, rows: before.estimatedRows, detail: "Full table scan" },
    { step: "Step 2", type: "Output", cost: 1, rows: before.estimatedRows, detail: "Return results" },
  ];
}

function generateAlternatives(sql: string, dialect: string, indexSQL: string[], sens: Sensitivity) {
  const alts: Array<{ label: string; sql: string; tradeoff: string }> = [];
  const base = sql.replace(/;\s*$/, "");
  if (/^\s*(SELECT|WITH)\b/i.test(sql)) {
    if (!/^\s*WITH\b/i.test(sql)) alts.push({ label: "CTE Version", sql: `WITH base AS (\n  ${base.replace(/\n/g, "\n  ")}\n)\nSELECT * FROM base;`, tradeoff: "Same result; easier to reuse or filter further in bigger queries" });
    if (!/\bLIMIT\b|FETCH\s+FIRST/i.test(sql)) alts.push({ label: "Paginated Version", sql: `${base}${/ORDER\s+BY/i.test(sql) ? "" : "\n-- add an ORDER BY so pages are stable"}\nLIMIT 50 OFFSET 0;`, tradeoff: "Safer for large tables — returns one page at a time" });
    if (indexSQL.length) alts.push({ label: "With Index First", sql: `-- Step 1: create the suggested index(es) once\n${indexSQL.slice(0, 2).join("\n")}\n\n-- Step 2: run the same query\n${sql}`, tradeoff: "Best performance on large tables; indexes cost some write speed and disk" });
  }
  if (sens.level !== "none" && /^\s*(UPDATE|DELETE|INSERT)\b/i.test(sql)) {
    if (sens.previewSQL) alts.push({ label: "Preview first (SELECT)", sql: sens.previewSQL, tradeoff: "Shows exactly which rows would be touched — nothing is changed" });
    alts.push({ label: "Run inside a transaction", sql: `${beginTransaction(normalizeDialect(dialect))}\n${base};\n-- check the affected rows, then choose one:\n-- COMMIT;    (keep the change)\n-- ROLLBACK;  (undo it)`, tradeoff: "Lets you undo a mistake before it becomes permanent" });
  }
  return alts;
}
