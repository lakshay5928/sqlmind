import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";

type QRow = { healthScore: number; dialect: string; complexity: string | null; warnings: string | null; aiProvider: string; beforeCost: number; afterCost: number; createdAt: Date };

export const dynamic = "force-dynamic";

const pad = (n: number) => String(n).padStart(2, "0");
const dayKey = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const dayTime = (d: Date) => `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;

export async function GET() {
  try {
    const all: QRow[] = await prisma.query.findMany({
      orderBy: { createdAt: "asc" },
      select: { healthScore: true, dialect: true, complexity: true, warnings: true, aiProvider: true, beforeCost: true, afterCost: true, createdAt: true },
    });
    if (all.length === 0) return NextResponse.json({ empty: true });

    // The 14-day window ends today, or on the day of the latest query if you have not used the app recently
    // (otherwise old data would fall outside the window and the charts would look empty).
    const latest = all[all.length - 1].createdAt;
    const end = new Date(Math.min(Date.now(), latest.getTime()));
    const dayMap: Record<string, number> = {};
    for (let i = 13; i >= 0; i--) dayMap[dayKey(new Date(end.getTime() - i * 864e5))] = 0;
    all.forEach((q: QRow) => { const d = dayKey(q.createdAt); if (dayMap[d] !== undefined) dayMap[d]++; });
    const queriesPerDay = Object.entries(dayMap).map(([date, count]) => ({ date, count }));
    const rangeEnd = dayKey(end);
    const rangeNote = rangeEnd === dayKey(new Date()) ? null : `Showing the 14 days up to ${rangeEnd} (your latest activity)`;

    // health score of the most recent 20 queries, oldest -> newest
    const healthTrend = all.slice(-20).map((q: QRow) => ({ date: dayTime(q.createdAt), score: q.healthScore }));
    const dialectMap: Record<string, number> = {};
    all.forEach((q: QRow) => { dialectMap[q.dialect] = (dialectMap[q.dialect] || 0) + 1; });
    const dialectDist = Object.entries(dialectMap).map(([name, count]) => ({ name, count }));
    const complexityMap: Record<string, number> = {};
    all.forEach((q: QRow) => { const c = q.complexity || "Simple"; complexityMap[c] = (complexityMap[c] || 0) + 1; });
    const complexityDist = Object.entries(complexityMap).map(([rating, count]) => ({ rating, count }));
    const warnMap: Record<string, number> = {};
    all.forEach((q: QRow) => {
      try { const ws = JSON.parse(q.warnings || "[]"); ws.forEach((w: { type: string }) => { warnMap[w.type] = (warnMap[w.type] || 0) + 1; }); } catch {}
    });
    const topWarnings = Object.entries(warnMap).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([type, count]) => ({ type, count }));
    const improved = all.filter((q: QRow) => q.afterCost < q.beforeCost && q.beforeCost > 0);
    const avgImprovement = improved.length > 0 ? Math.round(improved.reduce((s: number, q: QRow) => s + (1 - q.afterCost / q.beforeCost) * 100, 0) / improved.length) : 0;
    const providerMap: Record<string, number> = {};
    all.forEach((q: QRow) => { providerMap[q.aiProvider] = (providerMap[q.aiProvider] || 0) + 1; });
    return NextResponse.json({
      total: all.length, avgHealth: Math.round(all.reduce((s: number, q: QRow) => s + q.healthScore, 0) / all.length), avgImprovement,
      queriesPerDay, healthTrend, rangeNote, dialectDist, complexityDist, topWarnings,
      providerBreakdown: Object.entries(providerMap).map(([name, count]) => ({ name, count })),
    });
  } catch (e) { return NextResponse.json({ error: String(e) }, { status: 500 }); }
}
