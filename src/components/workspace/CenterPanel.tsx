"use client";
import { useState, useEffect, useRef, useMemo } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { Play, Sparkles, Copy, RotateCcw, FileCode, BookOpen, StickyNote, Check, Wand2, ShieldAlert, AlertTriangle, Info, X, Lightbulb } from "lucide-react";
import { toast } from "sonner";
import dynamic from "next/dynamic";
import type { QueryResult, InputNotice } from "@/app/workspace/page";
import { parseSQLSchema, getRelationships } from "@/lib/sql/schema-parser";
import { analyzeSensitivity, normalizeRole, ROLE_SUMMARY } from "@/lib/sql/safety";
import { adaptTemplateSQL, normalizeDialect, DIALECT_LABEL } from "@/lib/sql/dialect";

const MonacoEditor = dynamic(() => import("@monaco-editor/react"), { ssr: false });

interface Template { id: string; name: string; category: string; level?: string; topic?: string; description: string; sql: string; prompt?: string; learn?: string; tags: string }

const MONACO_OPTIONS = {
  fontSize: 13, fontFamily: "'JetBrains Mono', monospace", lineHeight: 1.7,
  minimap: { enabled: false }, scrollBeyondLastLine: false, wordWrap: "on" as const,
  theme: "vs-dark", padding: { top: 16, bottom: 16 }, scrollbar: { vertical: "hidden" as const },
  overviewRulerLanes: 0, hideCursorInOverviewRuler: true, renderLineHighlight: "gutter" as const,
  lineNumbers: "on" as const, glyphMargin: false, folding: false, lineDecorationsWidth: 0,
};

const NOTICE_STYLE = {
  danger: { box: "bg-red-500/8 border-red-500/30", title: "text-red-300", icon: ShieldAlert, iconCls: "text-red-400" },
  warning: { box: "bg-yellow-500/8 border-yellow-500/30", title: "text-yellow-300", icon: AlertTriangle, iconCls: "text-yellow-400" },
  info: { box: "bg-blue-500/8 border-blue-500/20", title: "text-blue-300", icon: Info, iconCls: "text-blue-400" },
} as const;

const VERDICT_STYLE = {
  ready: "bg-green-500/15 text-green-400",
  check: "bg-yellow-500/15 text-yellow-400",
  danger: "bg-red-500/15 text-red-400",
  blocked: "bg-red-500/20 text-red-300",
} as const;

function NoticeStack({ notices, compact = false }: { notices: Array<{ type: "info" | "warning" | "danger"; title: string; message: string }>; compact?: boolean }) {
  if (!notices.length) return null;
  return (
    <div className={`space-y-1.5 ${compact ? "max-h-40 overflow-y-auto" : ""}`}>
      {notices.map((n, i) => {
        const st = NOTICE_STYLE[n.type];
        const Icon = st.icon;
        return (
          <div key={i} className={`flex gap-2 rounded-lg border px-3 py-2 ${st.box}`}>
            <Icon size={13} className={`flex-none mt-0.5 ${st.iconCls}`} />
            <div className="min-w-0">
              <div className={`text-[11px] font-semibold ${st.title}`}>{n.title}</div>
              <div className="text-[11px] text-zinc-400 leading-relaxed whitespace-pre-line">{n.message}</div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

export default function CenterPanel({ mode, dialect, role, schema, loading, onSubmit, result, notice, onDismissNotice }: {
  mode: "nl" | "sql"; dialect: string; role: string; schema: string;
  loading: boolean; onSubmit: (input: string, notes?: string) => void; result: QueryResult | null;
  notice: InputNotice | null; onDismissNotice: () => void;
}) {
  const [nlInput, setNlInput] = useState("");
  const [sqlInput, setSqlInput] = useState("SELECT * FROM employees WHERE department = 'IT' LIMIT 10;");
  const [notes, setNotes] = useState("");
  const [showNotes, setShowNotes] = useState(false);
  const [showTemplates, setShowTemplates] = useState(false);
  const [templates, setTemplates] = useState<Template[]>([]);
  const [copied, setCopied] = useState(false);
  const [templateFilter, setTemplateFilter] = useState("All");
  const nlRef = useRef<HTMLTextAreaElement>(null);

  const tables = useMemo(() => (schema ? parseSQLSchema(schema) : []), [schema]);

  useEffect(() => {
    fetch("/api/templates").then(r => r.json()).then(setTemplates).catch(() => {});
  }, []);

  // In Natural Language mode keep the generated SQL ready in the SQL editor (the user's own SQL is never overwritten)
  useEffect(() => {
    if (result?.rawSQL && mode === "nl") setSqlInput(result.rawSQL);
  }, [result, mode]);

  // Beginner-friendly example prompts built from the loaded schema
  const examples = useMemo(() => {
    if (!tables.length) return ["Show all employees", "Top 5 highest salaries", "Count employees by department"];
    const t = tables[0];
    const rels = getRelationships(tables).filter(r => r.fromTable.toLowerCase() === t.name.toLowerCase());
    const num = t.columns.find(c => /INT|DEC|NUM|FLOAT|DOUBLE|REAL/i.test(c.type) && !c.primaryKey && !/_id$/i.test(c.name));
    const list = [`Show all ${t.name}`, `Count ${t.name}`];
    if (num) list.push(`Top 5 ${t.name} by ${num.name}`);
    if (rels[0]) list.push(`Show ${t.name} with their ${rels[0].toTable} name`);
    return list.slice(0, 4);
  }, [tables]);

  const liveSensitivity = useMemo(() => (mode === "sql" && sqlInput.trim() ? analyzeSensitivity(sqlInput, role) : null), [mode, sqlInput, role]);

  const handleSubmit = () => {
    const input = mode === "nl" ? nlInput.trim() : sqlInput.trim();
    onSubmit(input, notes || undefined);
  };

  const copySQL = async () => {
    const sql = result?.rawSQL || sqlInput;
    await navigator.clipboard.writeText(sql);
    setCopied(true); setTimeout(() => setCopied(false), 2000);
    toast.success("Copied to clipboard");
  };

  const applyTemplate = (t: Template) => {
    const firstTable = tables[0]?.name;
    const fill = (txt: string) => (firstTable ? txt.replace(/table_name/g, firstTable) : txt);
    if (isWriteTemplate(t) && normalizeRole(role) === "end_user") { toast.error("Not allowed for the End User role", { description: "This template changes data. Switch to Developer or Admin." }); return; }
    if (mode === "nl") setNlInput(fill(t.prompt || t.description));
    else setSqlInput(adaptTemplateSQL(fill(t.sql), normalizeDialect(dialect)));
    setShowTemplates(false);
    toast.success(`Template: ${t.name}`, { description: firstTable ? `table_name → ${firstTable}` : "replace table_name and the column names with your own" });
  };

  const categories = ["All", ...Array.from(new Set(templates.map(t => t.category)))];
  const filteredTemplates = templateFilter === "All" ? templates : templates.filter(t => t.category === templateFilter);
  const isWriteTemplate = (t: Template) => /^\s*(INSERT|UPDATE|DELETE|BEGIN)/i.test(t.sql);

  return (
    <div className="h-full flex flex-col">
      {/* Toolbar */}
      <div className="flex-none flex items-center justify-between px-4 py-2 border-b border-white/5 bg-black/20">
        <div className="flex items-center gap-2">
          <FileCode size={13} className="text-zinc-600" />
          <span className="text-xs text-zinc-500 font-mono">{dialect}.sql</span>
          {tables.length > 0
            ? <span className="text-[10px] bg-cyan-500/10 text-cyan-400 border border-cyan-500/20 px-2 py-0.5 rounded-full">Schema loaded · {tables.length} tables</span>
            : <span className="text-[10px] bg-yellow-500/10 text-yellow-400/80 border border-yellow-500/20 px-2 py-0.5 rounded-full">No schema — names will be assumed</span>}
        </div>
        <div className="flex items-center gap-2">
          <button onClick={() => setShowTemplates(!showTemplates)}
            className={`flex items-center gap-1.5 text-xs glass border rounded-lg px-2.5 py-1 transition-all ${showTemplates ? "border-purple-500/40 text-purple-300" : "border-white/5 text-zinc-500 hover:text-zinc-300 hover:border-white/10"}`}>
            <BookOpen size={11} /> Templates
          </button>
          <button onClick={() => setShowNotes(!showNotes)}
            className={`flex items-center gap-1.5 text-xs glass border rounded-lg px-2.5 py-1 transition-all ${showNotes ? "border-yellow-500/30 text-yellow-400 bg-yellow-500/5" : "border-white/5 text-zinc-500 hover:text-zinc-300 hover:border-white/10"}`}>
            <StickyNote size={11} /> Notes
          </button>
          <button onClick={copySQL}
            className="flex items-center gap-1.5 text-xs text-zinc-500 hover:text-zinc-300 glass border border-white/5 hover:border-white/10 rounded-lg px-2.5 py-1 transition-all">
            {copied ? <Check size={11} className="text-green-400" /> : <Copy size={11} />}
            {copied ? "Copied" : "Copy"}
          </button>
          <button onClick={() => { setSqlInput(""); setNlInput(""); onDismissNotice(); }}
            className="text-zinc-600 hover:text-zinc-400 transition-colors p-1" title="Clear">
            <RotateCcw size={12} />
          </button>
        </div>
      </div>

      {/* Templates */}
      <AnimatePresence>
        {showTemplates && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }}
            className="flex-none border-b border-white/5 bg-black/30 overflow-hidden">
            <div className="p-3">
              <div className="flex items-center justify-between mb-2">
                <div className="flex items-center gap-2 overflow-x-auto pb-1">
                  {categories.map(c => (
                    <button key={c} onClick={() => setTemplateFilter(c)}
                      className={`flex-none text-[10px] px-2.5 py-1 rounded-full border transition-all font-medium ${templateFilter === c ? "bg-purple-600/20 border-purple-500/40 text-purple-300" : "border-white/5 text-zinc-600 hover:text-zinc-400"}`}>
                      {c}
                    </button>
                  ))}
                </div>
                <span className="flex-none text-[10px] text-zinc-600 pl-2">
                  Click → {mode === "nl" ? "English prompt fills the box" : "SQL fills the editor"}
                </span>
              </div>
              <div className="grid grid-cols-2 gap-2 max-h-52 overflow-y-auto pr-1">
                {filteredTemplates.map(t => (
                  <button key={t.id} onClick={() => applyTemplate(t)}
                    className={`text-left glass rounded-lg p-2.5 border border-white/5 hover:border-purple-500/30 transition-all group ${isWriteTemplate(t) && normalizeRole(role) === "end_user" ? "opacity-40" : ""}`}>
                    <div className="flex items-center justify-between gap-2">
                      <div className="text-xs font-medium text-zinc-300 group-hover:text-white transition-colors">{t.name}</div>
                      {isWriteTemplate(t) && <span className="flex-none text-[9px] px-1.5 py-0.5 rounded bg-red-500/15 text-red-400">{normalizeRole(role) === "end_user" ? "🔒 not for End User" : "⚠ changes data"}</span>}
                    </div>
                    <div className="text-[10px] text-zinc-500 mt-0.5">{t.description}</div>
                    {t.learn && <div className="text-[10px] text-cyan-400/70 mt-1 flex gap-1"><Lightbulb size={9} className="flex-none mt-0.5" />{t.learn}</div>}
                  </button>
                ))}
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Notes */}
      <AnimatePresence>
        {showNotes && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }}
            className="flex-none border-b border-yellow-500/10 bg-yellow-500/3 overflow-hidden">
            <div className="p-3">
              <input value={notes} onChange={e => setNotes(e.target.value)} placeholder="Add notes about this query (saved to history)..."
                className="w-full bg-transparent text-xs text-zinc-300 placeholder:text-zinc-700 focus:outline-none" />
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Invalid input / error notice */}
      <AnimatePresence>
        {notice && (
          <motion.div initial={{ opacity: 0, y: -6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} className="flex-none px-4 pt-3">
            <div className="relative rounded-xl border border-orange-500/30 bg-orange-500/8 px-4 py-3">
              <button onClick={onDismissNotice} className="absolute top-2 right-2 text-zinc-500 hover:text-zinc-300"><X size={12} /></button>
              <div className="flex items-center gap-2 text-sm font-semibold text-orange-300"><AlertTriangle size={14} /> {notice.title}</div>
              <p className="text-xs text-zinc-300 mt-1.5 leading-relaxed whitespace-pre-line">{notice.message}</p>
              {notice.hint && <p className="text-[11px] text-cyan-300/80 mt-1.5 font-mono">{notice.hint}</p>}
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* SQL mode: result notices on top of the editor */}
      {mode === "sql" && result && !notice && result.notices.length > 0 && (
        <div className="flex-none px-4 pt-3"><NoticeStack notices={result.notices.filter(n => n.type !== "info" || result.notices.length <= 2)} compact /></div>
      )}

      {/* Editor area */}
      <div className="flex-1 flex flex-col overflow-hidden">
        {mode === "nl" ? (
          <div className="flex-1 flex flex-col p-4 gap-3 overflow-y-auto">
            <div className="flex-1 relative min-h-[170px]">
              <div className="absolute top-3 left-3 text-xs text-zinc-700 font-medium flex items-center gap-1.5">
                <Sparkles size={10} className="text-purple-400" />
                Natural Language Input
              </div>
              <textarea
                ref={nlRef}
                value={nlInput}
                onChange={e => setNlInput(e.target.value)}
                onKeyDown={e => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) handleSubmit(); }}
                placeholder={"Describe the data you want in plain English / Hinglish...\n\nExamples:\n• Show top 10 employees by salary\n• Count products grouped by category\n• You can also write in Hinglish"}
                className="w-full h-full bg-[#0D0D0F] border border-white/5 rounded-xl pt-8 pb-8 px-4 text-sm text-zinc-300 placeholder:text-zinc-700 resize-none focus:outline-none focus:border-purple-500/40 font-sans leading-relaxed transition-colors"
              />
              <div className="absolute bottom-3 right-3 text-[10px] text-zinc-700">Ctrl+Enter to run</div>
            </div>

            {/* Quick example chips (beginner help) */}
            <div className="flex-none flex items-center gap-1.5 flex-wrap">
              <span className="text-[10px] text-zinc-600 flex items-center gap-1"><Lightbulb size={10} /> Try:</span>
              {examples.map(ex => (
                <button key={ex} onClick={() => setNlInput(ex)}
                  className="text-[10px] px-2 py-1 rounded-full border border-white/5 text-zinc-500 hover:text-purple-300 hover:border-purple-500/30 transition-all">
                  {ex}
                </button>
              ))}
            </div>

            {/* Generated SQL + notices */}
            {result?.rawSQL && !notice && (
              <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} className="flex-none space-y-2">
                <div className="bg-[#0D0D0F] border border-white/5 rounded-xl overflow-hidden">
                  <div className="flex items-center justify-between px-3 py-2 border-b border-white/5">
                    <span className="text-[10px] text-zinc-600 font-mono">Generated SQL{result.usedFallback ? " · rule-based" : ""}</span>
                    <span className={`text-[10px] px-1.5 py-0.5 rounded font-medium ${VERDICT_STYLE[result.verdict.status]}`}>
                      {result.verdict.status === "ready" ? "✓ " : "⚠ "}{result.verdict.label}
                    </span>
                  </div>
                  <pre className="p-3 text-xs font-mono text-green-400 overflow-x-auto max-h-36 overflow-y-auto">{result.rawSQL}</pre>
                </div>
                <NoticeStack notices={result.notices} compact />
              </motion.div>
            )}
          </div>
        ) : (
          <div className="flex-1 relative overflow-hidden">
            <div className="h-full bg-[#0D0D0F]">
              <MonacoEditor
                height="100%"
                language="sql"
                value={sqlInput}
                onChange={v => setSqlInput(v || "")}
                options={MONACO_OPTIONS}
                theme="vs-dark"
              />
            </div>
          </div>
        )}
      </div>

      {/* Submit bar */}
      <div className="flex-none border-t border-white/5 bg-black/30 p-3 flex items-center justify-between gap-3">
        <div className="text-[10px] text-zinc-600 min-w-0">
          {liveSensitivity && liveSensitivity.level !== "none" ? (
            <span className={`inline-flex items-center gap-1 px-2 py-1 rounded-md font-medium ${liveSensitivity.level === "medium" ? "bg-yellow-500/10 text-yellow-400" : "bg-red-500/10 text-red-400"}`}>
              <ShieldAlert size={11} /> Sensitive: {liveSensitivity.operations.join(", ")}{liveSensitivity.blockedByRole ? " · blocked for this role" : " · review before running"}
            </span>
          ) : (
            <>
              {mode === "nl" ? "SQL is generated for your schema" : "Paste any SQL — it is analyzed and optimized"} · {DIALECT_LABEL[normalizeDialect(dialect)]}
              <span className="ml-2 text-zinc-500" title={ROLE_SUMMARY[normalizeRole(role)]}>· {ROLE_SUMMARY[normalizeRole(role)].split(" — ")[0]}: {ROLE_SUMMARY[normalizeRole(role)].split(" — ")[1]}</span>
            </>
          )}
        </div>
        <motion.button
          onClick={handleSubmit}
          disabled={loading}
          whileHover={{ scale: 1.02 }}
          whileTap={{ scale: 0.97 }}
          className="flex-none flex items-center gap-2 bg-gradient-to-r from-purple-600 to-violet-600 hover:from-purple-500 hover:to-violet-500 disabled:opacity-50 disabled:cursor-not-allowed text-white px-5 py-2 rounded-xl text-sm font-semibold transition-all shadow-lg shadow-purple-900/30"
        >
          {loading ? (
            <>
              <motion.div animate={{ rotate: 360 }} transition={{ duration: 1, repeat: Infinity, ease: "linear" }} className="w-3.5 h-3.5 border-2 border-white/30 border-t-white rounded-full" />
              Analyzing...
            </>
          ) : (
            <>
              {mode === "nl" ? <Wand2 size={14} /> : <Play size={14} />}
              {mode === "nl" ? "Generate & Analyze" : "Analyze SQL"}
            </>
          )}
        </motion.button>
      </div>
    </div>
  );
}
