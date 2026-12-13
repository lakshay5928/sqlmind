import { NextRequest, NextResponse } from "next/server";
import { processQuery, precheckInput, InvalidInputError } from "@/lib/ai/engine";
import { prisma } from "@/lib/db/prisma";
import { checkRateLimit, getSessionId } from "@/lib/security/rateLimit";

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }
    const { input, mode, dialect, role, schema, notes } = body;
    const queryMode: "nl" | "sql" = mode === "sql" ? "sql" : "nl";

    // Validate first: greetings / random text / wrong mode never use a rate-limit slot or an AI call.
    precheckInput(String(input ?? ""), queryMode);

    const sessionId = await getSessionId(req);
    const rl = await checkRateLimit(sessionId);
    if (!rl.allowed) {
      return NextResponse.json({
        error: "Rate limit exceeded",
        message: `Too many requests. Try again in ${rl.retryAfterSeconds}s.`,
        retryAfter: rl.retryAfterSeconds,
        remaining: 0,
        limit: rl.limit,
      }, { status: 429 });
    }

    const result = await processQuery(
      String(input),
      queryMode,
      dialect || "postgresql",
      role || "developer",
      schema || undefined
    );

    // Save to DB — session-scoped (no cross-session data leakage)
    let savedId: string | undefined;
    try {
      const saved = await prisma.query.create({
        data: {
          input: String(input),
          mode: queryMode,
          dialect: dialect || "postgresql",
          role: role || "developer",
          rawSql: result.rawSQL || "",
          optimized: result.optimizedSQL || "",
          explanation: result.englishExplanation || "",
          hindiExplanation: result.hindiExplanation || "",
          healthScore: result.health?.overall ?? 0,
          complexity: result.complexity?.rating || "Simple",
          warnings: JSON.stringify(result.warnings ?? []),
          indexes: JSON.stringify(result.indexes ?? []),
          beforeCost: result.playground?.before?.executionCost ?? 0,
          afterCost: result.playground?.after?.executionCost ?? 0,
          beforeMemory: result.playground?.before?.memoryMB ?? 0,
          afterMemory: result.playground?.after?.memoryMB ?? 0,
          beforeRows: result.playground?.before?.estimatedRows ?? 0,
          afterRows: result.playground?.after?.estimatedRows ?? 0,
          improvements: JSON.stringify(result.playground?.improvements ?? []),
          notes: notes ? String(notes) : null,
          schemaContext: schema ? String(schema).slice(0, 5000) : null,
          aiProvider: result.aiProvider || "rules",
        },
      });
      savedId = saved.id;
    } catch (dbErr) {
      // DB save failure shouldn't block the response
      process.stderr.write("DB save error: " + String(dbErr) + "\n");
    }

    return NextResponse.json({
      ...result,
      id: savedId,
      rateLimit: { remaining: rl.remaining, limit: rl.limit, resetIn: rl.retryAfterSeconds },
    });
  } catch (err: unknown) {
    if (err instanceof InvalidInputError) {
      // Not a server error: the input just isn't a valid request. Show a friendly message in the UI.
      return NextResponse.json({ error: err.title, code: err.code, message: err.message, hint: err.hint }, { status: 422 });
    }
    const msg = err instanceof Error ? err.message : typeof err === "string" ? err : "Unknown error";
    process.stderr.write("Query API error: " + msg + "\n");
    return NextResponse.json({ error: "Query processing failed", details: msg }, { status: 500 });
  }
}
