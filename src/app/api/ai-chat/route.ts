import { NextRequest, NextResponse } from "next/server";
import { callAI, detectProvider, describeAIError } from "@/lib/ai/provider";
import { analyzeSQL } from "@/lib/sql/rules";
import { parseSQLSchema, schemaToPrompt } from "@/lib/sql/schema-parser";

export async function POST(req: NextRequest) {
  try {
    const { message, currentSQL, schema, history } = await req.json();
    if (!message || typeof message !== "string" || !message.trim()) {
      return NextResponse.json({ error: "Message required" }, { status: 400 });
    }
    const provider = await detectProvider();
    const tables = schema ? parseSQLSchema(String(schema).slice(0, 100000)) : [];
    let fallbackNote = "";

    if (provider !== "rules") {
      const systemPrompt = `You are SQLMind AI, an expert SQL assistant and database coach.
${currentSQL ? `Current SQL in editor:\n\`\`\`sql\n${currentSQL}\n\`\`\`` : "No query is loaded in the editor yet."}
${tables.length ? `Database schema (only these tables/columns exist):\n${schemaToPrompt(tables)}` : "No schema is loaded, so any table/column names you use are assumptions — say so."}
Rules:
- You only help with SQL, databases and the query in the editor. For greetings, reply in one short friendly line and say what you can help with. For unrelated topics, politely say you can only help with SQL/database questions.
- Answer concisely and completely, with short markdown (small headings, bullets, \`code\`). Format SQL in \`\`\`sql blocks.
- If asked to modify the query, return the complete new SQL.
- Never invent tables or columns when a schema is loaded.
- Warn clearly before suggesting DELETE, UPDATE, DROP, TRUNCATE or ALTER.`;

      const messages = [
        ...(Array.isArray(history) ? history : []).slice(-6),
        { role: "user", content: message },
      ];
      const fullPrompt = messages.map((m: { role: string; content: string }) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`).join("\n\n");
      try {
        const res = await callAI(fullPrompt, systemPrompt);
        return NextResponse.json({ response: res.text, provider, model: res.model });
      } catch (e) {
        fallbackNote = `> ⚠️ The AI was unavailable (${describeAIError(e)}), so this answer comes from the rule engine.\n\n`;
      }
    }

    // Rule-based fallback
    const analysis = currentSQL ? analyzeSQL(currentSQL, tables) : null;
    let response = "";
    const m = message.toLowerCase();
    if (/^\s*(hi+|hello+|hey+|namaste)\W*$/.test(m)) {
      response = "Hello! 👋 I am your SQL assistant. I can **explain**, **optimize**, suggest **indexes** or check whether your current query is **production-ready**.";
    } else if (m.includes("explain") || m.includes("what does")) {
      response = analysis ? `**Query Analysis:**\n\n${analysis.warnings.length > 0 ? `⚠️ Issues: ${analysis.warnings.map(w => w.message).join(", ")}` : "✅ No major issues found."}\n\nHealth Score: **${analysis.health.overall}/100**\nComplexity: **${analysis.complexity.rating}**` : "Please load a SQL query in the editor first.";
    } else if (m.includes("optimize") || m.includes("improve")) {
      response = analysis ? `**Optimization Suggestions:**\n\n${analysis.warnings.map(w => `- ${w.message}${w.fix ? `\n  - Fix: ${w.fix}` : ""}`).join("\n") || "Your query looks well-optimized!"}` : "Please load a SQL query first.";
    } else if (m.includes("index")) {
      response = analysis?.indexes.length ? `**Recommended Indexes:**\n\n${analysis.indexes.map(i => `\`\`\`sql\n${i.sql}\n\`\`\`\n*${i.reason}*`).join("\n\n")}` : "No specific index suggestions for current query.";
    } else if (m.includes("production") || m.includes("safe")) {
      response = analysis ? (analysis.warnings.filter(w => w.severity === "critical" || w.severity === "high").length === 0 ? "✅ No critical issues found by the rule engine. Still double-check table/column names against your database." : `⚠️ **Production Issues Found:**\n\n${analysis.warnings.filter(w => w.severity === "critical" || w.severity === "high").map(w => `- ${w.message}`).join("\n")}`) : "Please load a query first.";
    } else {
      response = `I'm running in **rule-based mode**.\n\nI can help you with:\n- **Explain** — "explain this query"\n- **Optimize** — "how to optimize?"\n- **Indexes** — "what indexes do I need?"\n- **Production** — "is this production-ready?"\n\nFor full AI chat, add a valid **GROQ_API_KEY** or run **Ollama** locally.`;
    }
    return NextResponse.json({ response: fallbackNote + response, provider: "rules" });
  } catch (e) {
    return NextResponse.json({ error: String(e), response: "Something went wrong. Please try again." }, { status: 500 });
  }
}
