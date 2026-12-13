"use client";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

/** Consistently styled markdown (Tailwind's reset removes default heading/list styles). */
export default function Markdown({ children, className = "" }: { children: string; className?: string }) {
  return (
    <div className={`text-xs text-zinc-300 leading-relaxed ${className}`}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          h1: ({ children }) => <h3 className="text-[13px] font-semibold text-white mt-3 mb-1.5 first:mt-0">{children}</h3>,
          h2: ({ children }) => <h3 className="text-[11px] font-semibold uppercase tracking-wider text-purple-300 mt-4 mb-1.5 first:mt-0 border-b border-white/5 pb-1">{children}</h3>,
          h3: ({ children }) => <h4 className="text-xs font-semibold text-zinc-100 mt-3 mb-1">{children}</h4>,
          h4: ({ children }) => <h4 className="text-xs font-semibold text-zinc-100 mt-3 mb-1">{children}</h4>,
          p: ({ children }) => <p className="mb-2 last:mb-0">{children}</p>,
          ul: ({ children }) => <ul className="list-disc pl-4 mb-2 space-y-1 marker:text-purple-400">{children}</ul>,
          ol: ({ children }) => <ol className="list-decimal pl-4 mb-2 space-y-1.5 marker:text-purple-400 marker:font-semibold">{children}</ol>,
          li: ({ children }) => <li className="pl-0.5">{children}</li>,
          strong: ({ children }) => <strong className="font-semibold text-white">{children}</strong>,
          em: ({ children }) => <em className="text-zinc-400">{children}</em>,
          blockquote: ({ children }) => <blockquote className="border-l-2 border-yellow-500/50 bg-yellow-500/5 pl-3 py-1 my-2 text-yellow-200/90 rounded-r">{children}</blockquote>,
          code: ({ children, className: cls }) =>
            /language-/.test(cls || "")
              ? <code className="font-mono text-[11px] text-green-400">{children}</code>
              : <code className="font-mono text-[11px] bg-black/40 border border-white/5 text-cyan-300 rounded px-1 py-0.5">{children}</code>,
          pre: ({ children }) => <pre className="bg-black/40 border border-white/5 rounded-lg p-2.5 my-2 overflow-x-auto">{children}</pre>,
          table: ({ children }) => <div className="overflow-x-auto my-2"><table className="w-full text-[11px] border-collapse">{children}</table></div>,
          th: ({ children }) => <th className="border border-white/10 px-2 py-1 text-left bg-white/5 font-semibold">{children}</th>,
          td: ({ children }) => <td className="border border-white/10 px-2 py-1">{children}</td>,
          a: ({ children, href }) => <a href={href} target="_blank" rel="noreferrer" className="text-cyan-400 underline">{children}</a>,
        }}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}
