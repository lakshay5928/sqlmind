"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { motion } from "framer-motion";
import { X, ZoomIn, ZoomOut, Maximize2, ListTree } from "lucide-react";
import { parseSQLSchema, getRelationships, type ParsedTable, type Relationship } from "@/lib/sql/schema-parser";

const W = 250;
const ROW_H = 24;
const HEADER_H = 34;
const PAD = 6;
const GAP_X = 200;
const GAP_Y = 40;
const COLORS = ["#7C3AED", "#06B6D4", "#10B981", "#F59E0B", "#EF4444", "#EC4899", "#8B5CF6", "#14B8A6"];
const EXPLICIT = "#A78BFA";
const INFERRED = "#F59E0B";

type Pos = { x: number; y: number };
const k = (s: string) => s.toLowerCase();
const tableH = (t: ParsedTable) => HEADER_H + PAD * 2 + t.columns.length * ROW_H;
const rowY = (t: ParsedTable, col: string) => {
  const i = t.columns.findIndex(c => k(c.name) === k(col));
  return i < 0 ? HEADER_H / 2 : HEADER_H + PAD + i * ROW_H + ROW_H / 2;
};
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

/** Parents (referenced tables) on the left, children on the right; unrelated tables in a grid underneath. */
function computeLayout(tables: ParsedTable[], rels: Relationship[]): Record<string, Pos> {
  const byKey = new Map(tables.map(t => [k(t.name), t]));
  const linked = new Set<string>();
  rels.forEach(r => { if (k(r.fromTable) !== k(r.toTable)) { linked.add(k(r.fromTable)); linked.add(k(r.toTable)); } });

  const depth = new Map<string, number>();
  linked.forEach(n => depth.set(n, 0));
  for (let i = 0; i < tables.length; i++) {
    let changed = false;
    for (const r of rels) {
      const f = k(r.fromTable), t = k(r.toTable);
      if (f === t) continue;
      const want = (depth.get(t) ?? 0) + 1;
      if ((depth.get(f) ?? 0) < want && want <= tables.length) { depth.set(f, want); changed = true; }
    }
    if (!changed) break;
  }

  const cols = new Map<number, string[]>();
  Array.from(linked).sort().forEach(n => {
    const d = depth.get(n) ?? 0;
    cols.set(d, [...(cols.get(d) ?? []), n]);
  });
  const maxD = Math.max(0, ...Array.from(cols.keys()));

  // reduce crossings: order each column by the average index of its neighbours
  const idx = new Map<string, number>();
  const refresh = () => cols.forEach(list => list.forEach((n, i) => idx.set(n, i)));
  refresh();
  const neighbours = (n: string) => rels.flatMap(r => (k(r.fromTable) === n && k(r.toTable) !== n ? [k(r.toTable)] : k(r.toTable) === n && k(r.fromTable) !== n ? [k(r.fromTable)] : []));
  for (let pass = 0; pass < 4; pass++) {
    const order = pass % 2 === 0 ? Array.from({ length: maxD + 1 }, (_, i) => i) : Array.from({ length: maxD + 1 }, (_, i) => maxD - i);
    for (const d of order) {
      const list = cols.get(d);
      if (!list) continue;
      const score = (n: string) => { const nb = neighbours(n).map(x => idx.get(x) ?? 0); return nb.length ? nb.reduce((a, b) => a + b, 0) / nb.length : idx.get(n) ?? 0; };
      list.sort((a, b) => score(a) - score(b));
      list.forEach((n, i) => idx.set(n, i));
    }
  }

  const colH = (list: string[]) => list.reduce((h, n) => h + tableH(byKey.get(n)!) + GAP_Y, -GAP_Y);
  const tallest = Math.max(0, ...Array.from(cols.values()).map(colH));
  const pos: Record<string, Pos> = {};
  cols.forEach((list, d) => {
    let y = (tallest - colH(list)) / 2;
    list.forEach(n => { pos[n] = { x: d * (W + GAP_X), y }; y += tableH(byKey.get(n)!) + GAP_Y; });
  });

  // tables without any relationship
  const loose = tables.filter(t => !linked.has(k(t.name)));
  let gx = 0, gy = linked.size ? tallest + 90 : 0, rowMax = 0, count = 0;
  loose.forEach(t => {
    pos[k(t.name)] = { x: gx, y: gy };
    rowMax = Math.max(rowMax, tableH(t));
    gx += W + 40; count++;
    if (count % 4 === 0) { gx = 0; gy += rowMax + GAP_Y; rowMax = 0; }
  });
  return pos;
}

export default function ERDiagram({ schema, onClose }: { schema: string; onClose: () => void }) {
  const svgRef = useRef<SVGSVGElement>(null);
  const tables = useMemo(() => parseSQLSchema(schema), [schema]);
  const rels = useMemo(() => getRelationships(tables), [tables]);
  const byKey = useMemo(() => new Map(tables.map(t => [k(t.name), t])), [tables]);

  const [pos, setPos] = useState<Record<string, Pos>>({});
  const [view, setView] = useState({ z: 1, x: 40, y: 40 });
  const [selected, setSelected] = useState<string | null>(null);
  const [hoverRel, setHoverRel] = useState<number | null>(null);
  const [showRels, setShowRels] = useState(true);
  const dragRef = useRef<{ key: string; ox: number; oy: number } | null>(null);
  const panRef = useRef<{ sx: number; sy: number; vx: number; vy: number; moved: boolean } | null>(null);

  const fit = useCallback((p: Record<string, Pos>) => {
    const el = svgRef.current;
    const keys = Object.keys(p);
    if (!el || !keys.length) return;
    const rect = el.getBoundingClientRect();
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    keys.forEach(n => {
      const t = byKey.get(n); if (!t) return;
      minX = Math.min(minX, p[n].x); minY = Math.min(minY, p[n].y);
      maxX = Math.max(maxX, p[n].x + W); maxY = Math.max(maxY, p[n].y + tableH(t));
    });
    const bw = maxX - minX, bh = maxY - minY;
    const z = Math.max(0.2, Math.min(1, (rect.width - 80) / bw, (rect.height - 130) / bh));
    setView({ z, x: (rect.width - bw * z) / 2 - minX * z, y: Math.max(60, (rect.height - bh * z) / 2) - minY * z + 20 });
  }, [byKey]);

  useEffect(() => {
    const p = computeLayout(tables, rels);
    setPos(p);
    const id = requestAnimationFrame(() => fit(p));
    return () => cancelAnimationFrame(id);
  }, [tables, rels, fit]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // wheel zoom around the cursor (needs a non-passive native listener)
  useEffect(() => {
    const el = svgRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const mx = e.clientX - rect.left, my = e.clientY - rect.top;
      setView(v => {
        const nz = Math.max(0.2, Math.min(2.5, v.z * (e.deltaY < 0 ? 1.1 : 0.9)));
        const cx = (mx - v.x) / v.z, cy = (my - v.y) / v.z;
        return { z: nz, x: mx - cx * nz, y: my - cy * nz };
      });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const zoomBy = (f: number) => {
    const rect = svgRef.current?.getBoundingClientRect();
    const mx = (rect?.width ?? 800) / 2, my = (rect?.height ?? 600) / 2;
    setView(v => {
      const nz = Math.max(0.2, Math.min(2.5, v.z * f));
      const cx = (mx - v.x) / v.z, cy = (my - v.y) / v.z;
      return { z: nz, x: mx - cx * nz, y: my - cy * nz };
    });
  };

  const toContent = (e: React.MouseEvent) => {
    const rect = svgRef.current!.getBoundingClientRect();
    return { x: (e.clientX - rect.left - view.x) / view.z, y: (e.clientY - rect.top - view.y) / view.z };
  };

  const onTableDown = (e: React.MouseEvent, n: string) => {
    e.stopPropagation();
    const c = toContent(e);
    dragRef.current = { key: n, ox: c.x - pos[n].x, oy: c.y - pos[n].y };
    setSelected(n);
  };
  const onSvgDown = (e: React.MouseEvent) => {
    panRef.current = { sx: e.clientX, sy: e.clientY, vx: view.x, vy: view.y, moved: false };
  };
  const onMove = (e: React.MouseEvent) => {
    if (dragRef.current) {
      const c = toContent(e);
      const d = dragRef.current;
      setPos(p => ({ ...p, [d.key]: { x: c.x - d.ox, y: c.y - d.oy } }));
    } else if (panRef.current) {
      const p = panRef.current;
      const dx = e.clientX - p.sx, dy = e.clientY - p.sy;
      if (Math.abs(dx) + Math.abs(dy) > 3) p.moved = true;
      setView(v => ({ ...v, x: p.vx + dx, y: p.vy + dy }));
    }
  };
  const onUp = () => {
    if (panRef.current && !panRef.current.moved && !dragRef.current) setSelected(null);
    dragRef.current = null; panRef.current = null;
  };

  const explicitCount = rels.filter(r => r.kind === "explicit").length;
  const inferredCount = rels.length - explicitCount;

  // which columns light up (selected table's links or the hovered link)
  const activeCols = new Set<string>();
  rels.forEach((r, i) => {
    const on = hoverRel === i || (selected && (k(r.fromTable) === selected || k(r.toTable) === selected));
    if (on) { activeCols.add(`${k(r.fromTable)}.${k(r.fromColumn)}`); activeCols.add(`${k(r.toTable)}.${k(r.toColumn)}`); }
  });

  const link = (r: Relationship, i: number) => {
    const s = byKey.get(k(r.fromTable)), t = byKey.get(k(r.toTable));
    const ps = pos[k(r.fromTable)], pt = pos[k(r.toTable)];
    if (!s || !t || !ps || !pt) return null;
    const y1 = ps.y + rowY(s, r.fromColumn), y2 = pt.y + rowY(t, r.toColumn);
    let x1: number, x2: number, d1: number, d2: number;
    if (ps.x >= pt.x + W + 10) { x1 = ps.x; d1 = -1; x2 = pt.x + W; d2 = 1; }
    else if (ps.x + W + 10 <= pt.x) { x1 = ps.x + W; d1 = 1; x2 = pt.x; d2 = -1; }
    else { x1 = ps.x + W; d1 = 1; x2 = pt.x + W; d2 = 1; }
    const dx = d1 === d2 ? 70 + Math.abs(y2 - y1) * 0.12 : Math.max(50, Math.min(150, Math.abs(x2 - x1) / 2));
    const path = `M ${x1} ${y1} C ${x1 + d1 * dx} ${y1}, ${x2 + d2 * dx} ${y2}, ${x2} ${y2}`;
    const touches = selected ? (k(r.fromTable) === selected || k(r.toTable) === selected) : true;
    const hot = hoverRel === i || (selected !== null && touches);
    const color = r.kind === "explicit" ? EXPLICIT : INFERRED;
    const srcCol = s.columns.find(c => k(c.name) === k(r.fromColumn));
    const oneToOne = !!srcCol?.primaryKey && s.columns.filter(c => c.primaryKey).length === 1;
    const opacity = hoverRel === i ? 1 : selected ? (touches ? 0.95 : 0.1) : 0.7;
    const mid = { x: (x1 + x2) / 2 + (d1 === d2 ? d1 * dx * 0.75 : 0), y: (y1 + y2) / 2 };
    return (
      <g key={i} onMouseEnter={() => setHoverRel(i)} onMouseLeave={() => setHoverRel(null)} style={{ cursor: "pointer" }} opacity={opacity}>
        <path d={path} fill="none" stroke="transparent" strokeWidth={14} />
        <path d={path} fill="none" stroke={color} strokeWidth={hot ? 2.4 : 1.6} strokeDasharray={r.kind === "inferred" ? "7 5" : undefined} markerEnd={`url(#arrow-${r.kind})`} />
        <circle cx={x1} cy={y1} r={3.5} fill={color} />
        <text x={x1 + d1 * 10} y={y1 - 6} textAnchor={d1 > 0 ? "start" : "end"} fontSize="11" fontWeight="700" fill={color} fontFamily="JetBrains Mono, monospace">{oneToOne ? "1" : "N"}</text>
        <text x={x2 + d2 * 10} y={y2 - 6} textAnchor={d2 > 0 ? "start" : "end"} fontSize="11" fontWeight="700" fill={color} fontFamily="JetBrains Mono, monospace">1</text>
        {hoverRel === i && (
          <g transform={`translate(${mid.x}, ${mid.y})`}>
            <rect x={-110} y={-24} width={220} height={22} rx={6} fill="#0D0D0F" stroke={color} />
            <text y={-9} textAnchor="middle" fontSize="10" fill="#E4E4E7" fontFamily="JetBrains Mono, monospace">
              {clip(`${r.fromTable}.${r.fromColumn} → ${r.toTable}.${r.toColumn}`, 36)}
            </text>
          </g>
        )}
      </g>
    );
  };

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="fixed inset-0 z-50 flex flex-col bg-[#09090B]">
      {/* header */}
      <div className="absolute top-0 left-0 right-0 z-20 flex items-center justify-between px-4 py-2.5 bg-black/60 backdrop-blur border-b border-white/5">
        <div className="flex items-center gap-3 flex-wrap">
          <span className="text-sm font-semibold text-white">ER Diagram</span>
          <span className="text-[11px] text-zinc-500">{tables.length} tables · <span style={{ color: EXPLICIT }}>{explicitCount} declared FK</span> · <span style={{ color: INFERRED }}>{inferredCount} inferred</span></span>
          {selected && byKey.get(selected) && (
            <span className="text-xs bg-purple-500/20 text-purple-300 border border-purple-500/30 px-2 py-0.5 rounded-full font-mono">{byKey.get(selected)!.name}</span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <button onClick={() => setShowRels(s => !s)} title="Relationships list" className={`glass border rounded-lg p-1.5 transition-all ${showRels ? "border-purple-500/40 text-purple-300" : "border-white/5 text-zinc-400 hover:text-white"}`}><ListTree size={13} /></button>
          <button onClick={() => zoomBy(1.2)} className="glass border border-white/5 hover:border-white/15 text-zinc-400 hover:text-white rounded-lg p-1.5"><ZoomIn size={13} /></button>
          <button onClick={() => zoomBy(1 / 1.2)} className="glass border border-white/5 hover:border-white/15 text-zinc-400 hover:text-white rounded-lg p-1.5"><ZoomOut size={13} /></button>
          <button onClick={() => fit(pos)} title="Fit to screen" className="glass border border-white/5 hover:border-white/15 text-zinc-400 hover:text-white rounded-lg p-1.5"><Maximize2 size={13} /></button>
          <span className="text-xs text-zinc-600 font-mono w-10 text-center">{Math.round(view.z * 100)}%</span>
          <button onClick={onClose} className="glass border border-white/5 hover:border-red-500/30 text-zinc-400 hover:text-red-400 rounded-lg p-1.5 ml-2"><X size={13} /></button>
        </div>
      </div>

      {tables.length === 0 && (
        <div className="absolute inset-0 flex items-center justify-center text-sm text-zinc-500">No CREATE TABLE statement was found in the schema.</div>
      )}

      <svg ref={svgRef} className="w-full h-full cursor-grab active:cursor-grabbing select-none"
        style={{ background: "radial-gradient(ellipse at center, #0D0B14 0%, #09090B 100%)" }}
        onMouseDown={onSvgDown} onMouseMove={onMove} onMouseUp={onUp} onMouseLeave={() => { dragRef.current = null; panRef.current = null; }}>
        <defs>
          <marker id="arrow-explicit" markerWidth="10" markerHeight="8" refX="9" refY="4" orient="auto" markerUnits="userSpaceOnUse"><polygon points="0 0, 10 4, 0 8" fill={EXPLICIT} /></marker>
          <marker id="arrow-inferred" markerWidth="10" markerHeight="8" refX="9" refY="4" orient="auto" markerUnits="userSpaceOnUse"><polygon points="0 0, 10 4, 0 8" fill={INFERRED} /></marker>
        </defs>
        <g transform={`translate(${view.x}, ${view.y}) scale(${view.z})`}>
          {/* links under tables */}
          {rels.map((r, i) => link(r, i))}

          {tables.map((t, ti) => {
            const p = pos[k(t.name)];
            if (!p) return null;
            const color = COLORS[ti % COLORS.length];
            const isSel = selected === k(t.name);
            const h = tableH(t);
            return (
              <g key={t.name} transform={`translate(${p.x}, ${p.y})`} onMouseDown={e => onTableDown(e, k(t.name))} style={{ cursor: "grab" }}>
                <rect x={3} y={3} width={W} height={h} rx={10} fill="black" opacity={0.4} />
                <rect width={W} height={h} rx={10} fill="#111113" stroke={isSel ? color : "#27272A"} strokeWidth={isSel ? 2 : 1} />
                <path d={`M0 ${HEADER_H} V10 a10 10 0 0 1 10 -10 H${W - 10} a10 10 0 0 1 10 10 V${HEADER_H} Z`} fill={color} opacity={0.9} />
                <text x={12} y={22} fontSize="13" fontWeight="700" fill="white" fontFamily="JetBrains Mono, monospace">{clip(t.name, 22)}</text>
                <text x={W - 12} y={22} textAnchor="end" fontSize="10" fill="white" opacity={0.75}>{t.columns.length} cols</text>
                {t.columns.map((c, ci) => {
                  const cy = HEADER_H + PAD + ci * ROW_H;
                  const lit = activeCols.has(`${k(t.name)}.${k(c.name)}`);
                  const isFK = rels.some(r => k(r.fromTable) === k(t.name) && k(r.fromColumn) === k(c.name));
                  return (
                    <g key={c.name}>
                      {lit && <rect x={2} y={cy} width={W - 4} height={ROW_H} fill={color} opacity={0.22} />}
                      {c.primaryKey && <><rect x={8} y={cy + 6} width={20} height={13} rx={3} fill="#F59E0B" opacity={0.2} /><text x={18} y={cy + 16} textAnchor="middle" fontSize="8.5" fontWeight="700" fill="#F59E0B">PK</text></>}
                      {isFK && <><rect x={c.primaryKey ? 31 : 8} y={cy + 6} width={20} height={13} rx={3} fill="#A78BFA" opacity={0.2} /><text x={c.primaryKey ? 41 : 18} y={cy + 16} textAnchor="middle" fontSize="8.5" fontWeight="700" fill="#A78BFA">FK</text></>}
                      <text x={12 + (c.primaryKey ? 23 : 0) + (isFK ? 23 : 0)} y={cy + 16} fontSize="11" fill={lit ? "white" : "#D4D4D8"} fontFamily="JetBrains Mono, monospace">{clip(c.name, c.primaryKey && isFK ? 15 : c.primaryKey || isFK ? 18 : 22)}</text>
                      <text x={W - 10} y={cy + 16} textAnchor="end" fontSize="9.5" fill="#71717A" fontFamily="JetBrains Mono, monospace">{clip(c.type, 13)}</text>
                    </g>
                  );
                })}
              </g>
            );
          })}
        </g>
      </svg>

      {/* relationships list */}
      {showRels && rels.length > 0 && (
        <div className="absolute left-3 bottom-3 z-20 w-80 max-h-60 overflow-y-auto rounded-xl bg-black/70 backdrop-blur border border-white/10 p-2">
          <div className="text-[10px] font-semibold text-zinc-400 px-1 pb-1.5">Relationships (child → parent)</div>
          {rels.map((r, i) => (
            <button key={i} onMouseEnter={() => setHoverRel(i)} onMouseLeave={() => setHoverRel(null)} onClick={() => setSelected(k(r.fromTable))}
              className={`w-full text-left px-2 py-1.5 rounded-lg text-[10px] font-mono transition-colors ${hoverRel === i ? "bg-white/10" : "hover:bg-white/5"}`}>
              <div className="text-zinc-200">{r.fromTable}.<span className="text-purple-300">{r.fromColumn}</span> → {r.toTable}.<span className="text-purple-300">{r.toColumn}</span></div>
              <div style={{ color: r.kind === "explicit" ? EXPLICIT : INFERRED }} className="text-[9px] mt-0.5">{r.kind === "explicit" ? "declared FOREIGN KEY" : "inferred from column names (not declared)"}</div>
            </button>
          ))}
        </div>
      )}

      {/* legend + hint */}
      <div className="absolute right-3 bottom-3 z-20 rounded-xl bg-black/70 backdrop-blur border border-white/10 px-3 py-2 text-[10px] text-zinc-400 space-y-1">
        <div className="flex items-center gap-2"><svg width="28" height="8"><line x1="0" y1="4" x2="28" y2="4" stroke={EXPLICIT} strokeWidth="2" /></svg> Declared FOREIGN KEY</div>
        <div className="flex items-center gap-2"><svg width="28" height="8"><line x1="0" y1="4" x2="28" y2="4" stroke={INFERRED} strokeWidth="2" strokeDasharray="5 3" /></svg> Inferred from names</div>
        <div><span className="text-amber-400 font-bold">PK</span> primary key · <span className="text-purple-300 font-bold">FK</span> foreign key</div>
        <div><span className="font-bold text-zinc-200">N → 1</span>: many child rows point to one parent row</div>
        <div className="text-zinc-600 pt-0.5">Click table to highlight · drag to move · scroll to zoom · Esc to close</div>
      </div>
    </motion.div>
  );
}
