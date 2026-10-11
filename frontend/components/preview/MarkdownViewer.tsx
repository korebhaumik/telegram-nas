"use client";

import React, { useState, useMemo } from "react";
import { marked } from "marked";
import DOMPurify from "dompurify";
import { Copy, Check, Eye, Code, BookOpen } from "lucide-react";

interface MarkdownViewerProps {
  content: string;
}

export default function MarkdownViewer({ content }: MarkdownViewerProps) {
  const [viewMode, setViewMode] = useState<"rendered" | "raw">("rendered");
  const [copied, setCopied] = useState(false);

  // Configure marked for GFM
  const renderedHtml = useMemo(() => {
    try {
      const html = marked.parse(content, { gfm: true, breaks: true, async: false }) as string;
      return DOMPurify.sanitize(html, { USE_PROFILES: { html: true }, FORBID_TAGS: ["img", "iframe", "form", "style"], FORBID_ATTR: ["style", "target"] });
    } catch {
      return `<p class="text-rose-400">Failed to parse Markdown document.</p>`;
    }
  }, [content]);

  // Statistics
  const stats = useMemo(() => {
    const lines = content.split("\n").length;
    const words = content.trim().split(/\s+/).filter(Boolean).length;
    const chars = content.length;
    return { lines, words, chars };
  }, [content]);

  const handleCopy = async () => {
    try { await navigator.clipboard.writeText(content); setCopied(true); setTimeout(() => setCopied(false), 2000); }
    catch { alert("Clipboard unavailable; select and copy the text manually."); }
  };

  return (
    <div className="flex flex-col h-full w-full rounded-xl bg-[#090a0f] border border-white/5 overflow-hidden select-text text-xs">
      {/* Viewer Sub-toolbar */}
      <div className="flex items-center justify-between px-3.5 py-2 border-b border-white/5 bg-neutral-900/60 select-none shrink-0 gap-2 flex-wrap">
        <div className="flex items-center gap-2 text-neutral-400 text-[11px]">
          <BookOpen className="w-3.5 h-3.5 text-cyan-400" />
          <span className="font-mono text-neutral-300 font-medium">{stats.words} words</span>
          <span className="text-neutral-600">•</span>
          <span className="font-mono">{stats.lines} lines</span>
          <span className="text-neutral-600 hidden sm:inline">•</span>
          <span className="font-mono hidden sm:inline">{stats.chars.toLocaleString()} chars</span>
        </div>

        <div className="flex items-center gap-2">
          {/* Rendered / Raw Toggle */}
          <div className="flex items-center p-0.5 rounded-lg bg-neutral-950 border border-white/5">
            <button
              type="button"
              onClick={() => setViewMode("rendered")}
              className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors ${
                viewMode === "rendered"
                  ? "bg-cyan-500/20 text-cyan-300 font-semibold shadow-sm"
                  : "text-neutral-400 hover:text-neutral-200"
              }`}
            >
              <Eye className="w-3 h-3" />
              <span>Preview</span>
            </button>
            <button
              type="button"
              onClick={() => setViewMode("raw")}
              className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors ${
                viewMode === "raw"
                  ? "bg-cyan-500/20 text-cyan-300 font-semibold shadow-sm"
                  : "text-neutral-400 hover:text-neutral-200"
              }`}
            >
              <Code className="w-3 h-3" />
              <span>Raw</span>
            </button>
          </div>

          <button
            type="button"
            onClick={handleCopy}
            className="flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-medium bg-white/5 hover:bg-white/10 text-neutral-300 hover:text-white transition-colors border border-white/5"
            title="Copy markdown text"
          >
            {copied ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3 text-neutral-400" />}
            <span className="hidden sm:inline">{copied ? "Copied" : "Copy"}</span>
          </button>
        </div>
      </div>

      {/* Content Area */}
      <div className="flex-1 overflow-auto p-5 scrollbar-thin">
        {viewMode === "rendered" ? (
          <div
            className="markdown-body max-w-4xl mx-auto"
            dangerouslySetInnerHTML={{ __html: renderedHtml }}
          />
        ) : (
          <pre className="font-mono text-xs text-neutral-200 whitespace-pre-wrap break-all leading-relaxed m-0 max-w-4xl mx-auto">
            {content}
          </pre>
        )}
      </div>
    </div>
  );
}
