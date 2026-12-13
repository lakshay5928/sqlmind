import type { QueryResult } from "@/lib/ai/engine";

const esc = (s: string) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function inline(text: string): string {
  return esc(text)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
}

/** Small, safe markdown -> HTML converter (headings, lists, code blocks, bold, inline code). */
export function mdToHtml(md: string): string {
  const lines = (md || "").replace(/\r/g, "").split("\n");
  const out: string[] = [];
  let list: "ul" | "ol" | null = null;
  let code: string[] | null = null;
  const closeList = () => { if (list) { out.push(`</${list}>`); list = null; } };
  for (const raw of lines) {
    if (/^```/.test(raw.trim())) {
      if (code) { out.push(`<pre>${esc(code.join("\n"))}</pre>`); code = null; } else { closeList(); code = []; }
      continue;
    }
    if (code) { code.push(raw); continue; }
    const line = raw.trim();
    if (!line) { closeList(); continue; }
    const h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) { closeList(); out.push(`<h4>${inline(h[2])}</h4>`); continue; }
    const ol = line.match(/^\d+[.)]\s+(.*)$/);
    const ul = line.match(/^[-*•]\s+(.*)$/);
    if (ol || ul) {
      const kind = ol ? "ol" : "ul";
      if (list !== kind) { closeList(); out.push(`<${kind}>`); list = kind; }
      out.push(`<li>${inline((ol || ul)![1])}</li>`);
      continue;
    }
    closeList();
    out.push(`<p>${inline(line)}</p>`);
  }
  if (code) out.push(`<pre>${esc(code.join("\n"))}</pre>`);
  closeList();
  return out.join("\n");
}

const STATUS_COLOR: Record<string, string> = { ready: "#15803d", check: "#b45309", danger: "#b91c1c", blocked: "#b91c1c" };
const SEV_COLOR: Record<string, string> = { critical: "#b91c1c", high: "#c2410c", medium: "#b45309", low: "#4b5563" };

/** A clean, print-ready report page: only the model's analysis, no application UI. */
export function buildReportHTML(r: QueryResult): string {
  const date = new Date().toLocaleString();
  const req = r.request;
  const scoreCell = (label: string, v: number) => `<div class="score"><div class="num" style="color:${v >= 80 ? "#15803d" : v >= 60 ? "#b45309" : "#b91c1c"}">${v}</div><div class="lbl">${label}</div></div>`;
  const sens = r.sensitivity;
  const changed = r.optimizedSQL.replace(/\s+/g, " ").trim() !== r.rawSQL.replace(/\s+/g, " ").trim();

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>SQLMind Report</title>
<style>
  *{box-sizing:border-box} body{font-family:Segoe UI,Arial,sans-serif;color:#111827;max-width:860px;margin:0 auto;padding:28px;line-height:1.55;font-size:14px}
  h1{font-size:22px;margin:0} h2{font-size:15px;margin:26px 0 8px;padding-bottom:5px;border-bottom:2px solid #e5e7eb;color:#4c1d95} h4{margin:12px 0 4px;font-size:14px}
  .meta{color:#6b7280;font-size:12px;margin-top:4px} .bar{display:flex;justify-content:space-between;align-items:flex-start;gap:12px}
  pre{background:#f3f4f6;border:1px solid #e5e7eb;border-radius:6px;padding:10px;white-space:pre-wrap;word-break:break-word;font-family:Consolas,monospace;font-size:12.5px}
  code{background:#f3f4f6;padding:1px 4px;border-radius:3px;font-family:Consolas,monospace;font-size:12.5px}
  .badge{display:inline-block;padding:3px 10px;border-radius:999px;color:#fff;font-weight:600;font-size:12px}
  .scores{display:flex;gap:10px;margin:8px 0} .score{flex:1;text-align:center;border:1px solid #e5e7eb;border-radius:8px;padding:8px}
  .score .num{font-size:22px;font-weight:700} .score .lbl{font-size:11px;color:#6b7280}
  table{width:100%;border-collapse:collapse;font-size:13px} th,td{border:1px solid #e5e7eb;padding:6px 8px;text-align:left;vertical-align:top} th{background:#f9fafb}
  .note{border-left:4px solid #d1d5db;background:#f9fafb;padding:8px 12px;margin:6px 0;border-radius:4px}
  .note.danger{border-color:#b91c1c;background:#fef2f2} .note.warning{border-color:#b45309;background:#fffbeb} .note.info{border-color:#2563eb;background:#eff6ff}
  .btn{background:#6d28d9;color:#fff;border:0;border-radius:6px;padding:8px 14px;font-size:13px;cursor:pointer}
  .foot{margin-top:30px;color:#6b7280;font-size:11px;border-top:1px solid #e5e7eb;padding-top:8px}
  @media print{.no-print{display:none!important} body{padding:0} h2{break-after:avoid} pre,table,.note{break-inside:avoid}}
</style></head><body>
<div class="bar"><div><h1>SQLMind — Query Analysis Report</h1>
<div class="meta">Generated ${esc(date)} · Mode: ${req.mode === "nl" ? "Natural Language" : "Raw SQL"} · Dialect: ${esc(req.dialect)} · Role: ${esc(req.role)} · Analyzed by: ${esc(r.aiProvider)}${r.aiModel ? " (" + esc(r.aiModel) + ")" : ""}</div></div>
<button class="btn no-print" onclick="window.print()">Print / Save as PDF</button></div>

<h2>1. Verdict</h2>
<span class="badge" style="background:${STATUS_COLOR[r.verdict.status]}">${esc(r.verdict.label)}</span>
${r.verdict.reasons.length ? `<ul>${r.verdict.reasons.map(x => `<li>${esc(x)}</li>`).join("")}</ul>` : ""}
${r.notices.map(n => `<div class="note ${n.type}"><strong>${esc(n.title)}</strong><br>${esc(n.message)}</div>`).join("")}

<h2>2. Request</h2>
<pre>${esc(req.input)}</pre>

<h2>3. ${req.mode === "nl" ? "Generated SQL" : "Input SQL"}</h2>
<pre>${esc(r.rawSQL)}</pre>
${changed ? `<h4>Optimized SQL</h4><pre>${esc(r.optimizedSQL)}</pre>` : `<p><em>No safe automatic optimization was found for this query.</em></p>`}

${sens.level !== "none" ? `<h2>4. Safety review</h2>
<p><strong>Level:</strong> ${esc(sens.level.toUpperCase())} · <strong>Operations:</strong> ${esc(sens.operations.join(", "))}</p>
<ul>${sens.reasons.map(x => `<li>${esc(x)}</li>`).join("")}</ul>
${sens.previewSQL ? `<h4>Preview the affected rows first</h4><pre>${esc(sens.previewSQL)}</pre>` : ""}
${sens.checklist.length ? `<h4>Before running</h4><ul>${sens.checklist.map(x => `<li>${esc(x)}</li>`).join("")}</ul>` : ""}` : ""}

<h2>5. Health score</h2>
<div class="scores">${scoreCell("Overall", r.health.overall)}${scoreCell("Performance", r.health.performance)}${scoreCell("Security", r.health.security)}${scoreCell("Readability", r.health.readability)}${scoreCell("Optimization", r.health.optimization)}</div>
<p>Complexity: <strong>${esc(r.complexity.rating)}</strong> — ${r.complexity.joins} join(s), ${r.complexity.subqueries} subquer${r.complexity.subqueries === 1 ? "y" : "ies"}, ${r.complexity.aggregations} aggregation(s).</p>

<h2>6. Warnings (${r.warnings.length})</h2>
${r.warnings.length ? `<table><tr><th>Severity</th><th>Issue</th><th>Suggested fix</th></tr>${r.warnings.map(w => `<tr><td style="color:${SEV_COLOR[w.severity] || "#4b5563"};font-weight:600">${esc(w.severity.toUpperCase())}</td><td>${esc(w.message)}</td><td>${esc(w.fix || "—")}</td></tr>`).join("")}</table>` : "<p>No warnings.</p>"}

<h2>7. Index suggestions</h2>
${r.indexes.length ? `<table><tr><th>Table.column</th><th>Why</th><th>SQL</th></tr>${r.indexes.map(i => `<tr><td>${esc(i.table)}.${esc(i.column)}</td><td>${esc(i.reason)}</td><td><code>${esc(i.sql)}</code></td></tr>`).join("")}</table>` : "<p>No additional indexes suggested.</p>"}

<h2>8. Explanation (English)</h2>
${mdToHtml(r.englishExplanation)}
${r.hindiExplanation ? `<h2>9. Explanation (Hindi / Hinglish)</h2>${mdToHtml(r.hindiExplanation)}` : ""}

<h2>10. Estimated execution plan</h2>
<table><tr><th>#</th><th>Operation</th><th>Detail</th><th>Est. rows</th></tr>${r.executionPlan.map((s, i) => `<tr><td>${i + 1}</td><td>${esc(s.type)}</td><td>${esc(s.detail)}</td><td>${s.rows.toLocaleString()}</td></tr>`).join("")}</table>
<p class="meta">The plan and cost numbers are heuristic estimates, not measurements. Use Live EXPLAIN on a real database for actual figures.</p>

<div class="foot">SQLMind report · ${esc(date)}. Always verify table/column names and test on a copy of your data before running changes on a production database.</div>
</body></html>`;
}

export function buildMarkdownReport(r: QueryResult): string {
  const req = r.request;
  const changed = r.optimizedSQL.replace(/\s+/g, " ").trim() !== r.rawSQL.replace(/\s+/g, " ").trim();
  const parts: string[] = [
    `# SQLMind — Query Analysis Report`,
    `_Mode: ${req.mode === "nl" ? "Natural Language" : "Raw SQL"} · Dialect: ${req.dialect} · Role: ${req.role} · Analyzed by: ${r.aiProvider}${r.aiModel ? ` (${r.aiModel})` : ""}_`,
    `## Verdict\n**${r.verdict.label}**${r.verdict.reasons.length ? "\n" + r.verdict.reasons.map(x => `- ${x}`).join("\n") : ""}`,
    r.notices.length ? r.notices.map(n => `> **${n.title}** — ${n.message}`).join("\n>\n") : "",
    `## Request\n${req.input}`,
    `## ${req.mode === "nl" ? "Generated SQL" : "Input SQL"}\n\`\`\`sql\n${r.rawSQL}\n\`\`\``,
    changed ? `## Optimized SQL\n\`\`\`sql\n${r.optimizedSQL}\n\`\`\`` : "",
    r.sensitivity.level !== "none"
      ? `## Safety review\n**Level:** ${r.sensitivity.level.toUpperCase()} · **Operations:** ${r.sensitivity.operations.join(", ")}\n${r.sensitivity.reasons.map(x => `- ${x}`).join("\n")}${r.sensitivity.previewSQL ? `\n\n**Preview first:**\n\`\`\`sql\n${r.sensitivity.previewSQL}\n\`\`\`` : ""}\n\n**Before running:**\n${r.sensitivity.checklist.map(x => `- ${x}`).join("\n")}`
      : "",
    `## Health score\n- Overall: ${r.health.overall}/100\n- Performance: ${r.health.performance}/100\n- Security: ${r.health.security}/100\n- Readability: ${r.health.readability}/100\n- Optimization: ${r.health.optimization}/100\n- Complexity: ${r.complexity.rating}`,
    `## Warnings\n${r.warnings.length ? r.warnings.map(w => `- **${w.severity.toUpperCase()}**: ${w.message}${w.fix ? ` _(Fix: ${w.fix})_` : ""}`).join("\n") : "None"}`,
    `## Index suggestions\n${r.indexes.length ? r.indexes.map(i => `- \`${i.sql}\` — ${i.reason}`).join("\n") : "None"}`,
    `## Explanation (English)\n${r.englishExplanation.replace(/^## /gm, "### ")}`,
    r.hindiExplanation ? `## Explanation (Hindi / Hinglish)\n${r.hindiExplanation.replace(/^## /gm, "### ")}` : "",
  ];
  return parts.filter(Boolean).join("\n\n");
}
