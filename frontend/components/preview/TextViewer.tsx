"use client";

import React, { useState, useMemo } from "react";
import { Copy, Check, WrapText, FileCode } from "lucide-react";

interface TextViewerProps {
  content: string;
  filename: string;
}

export default function TextViewer({ content, filename }: TextViewerProps) {
  const [copied, setCopied] = useState(false);
  const [wrapLines, setWrapLines] = useState(false);

  const lines = useMemo(() => content.split("\n"), [content]);
  const ext = filename.split(".").pop()?.toUpperCase() || "TXT";

  const handleCopy = async () => {
    try { await navigator.clipboard.writeText(content); setCopied(true); setTimeout(() => setCopied(false), 2000); }
    catch { alert("Clipboard unavailable; select and copy the text manually."); }
  };

  return (
    <div className="flex flex-col h-full w-full rounded-xl bg-[#090a0f] border border-white/5 overflow-hidden select-text text-xs">
      {/* Viewer Sub-toolbar */}
      <div className="flex items-center justify-between px-4 py-2 border-b border-white/5 bg-neutral-900/50 select-none shrink-0 gap-3">
        <div className="flex items-center gap-2 text-neutral-400">
          <FileCode className="w-3.5 h-3.5 text-cyan-400" />
          <span className="font-mono text-[11px] font-medium text-neutral-300">
            {lines.length} {lines.length === 1 ? "line" : "lines"}
          </span>
          <span className="text-neutral-600">•</span>
          <span className="font-mono text-[11px] text-neutral-400">
            {content.length.toLocaleString()} chars
          </span>
          <span className="text-neutral-600">•</span>
          <span className="px-1.5 py-0.5 rounded bg-white/5 text-[10px] font-mono text-cyan-300 font-semibold">
            {ext}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setWrapLines(!wrapLines)}
            className={`flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-medium transition-colors border ${
              wrapLines
                ? "bg-cyan-500/20 text-cyan-300 border-cyan-500/30"
                : "bg-white/5 text-neutral-400 border-transparent hover:text-white hover:bg-white/10"
            }`}
            title="Toggle word wrap"
          >
            <WrapText className="w-3 h-3" />
            <span className="hidden sm:inline">Wrap</span>
          </button>

          <button
            type="button"
            onClick={handleCopy}
            className="flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-medium bg-white/5 hover:bg-white/10 text-neutral-300 hover:text-white transition-colors border border-white/5"
            title="Copy all text"
          >
            {copied ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
            <span>{copied ? "Copied" : "Copy"}</span>
          </button>
        </div>
      </div>

      {/* Code / Text Area */}
      <div className="flex-1 overflow-auto flex font-mono text-[11.5px] leading-6 scrollbar-thin">
        {/* Line Numbers Gutter */}
        <div className="select-none bg-[#0c0d14] text-neutral-600 py-3 px-3 text-right border-r border-white/5 shrink-0 sticky left-0 min-w-[44px]">
          {lines.map((_, i) => (
            <div key={i} className="leading-6 hover:text-neutral-400 transition-colors">
              {i + 1}
            </div>
          ))}
        </div>

        {/* Text Lines */}
        <pre
          className={`flex-1 py-3 px-4 text-neutral-200 font-mono tab-4 m-0 ${
            wrapLines ? "whitespace-pre-wrap break-all" : "whitespace-pre"
          }`}
        >
          {content}
        </pre>
      </div>
    </div>
  );
}
