"use client";

import React, { useState, useMemo } from "react";
import { Copy, Check, WrapText, FileCode } from "lucide-react";
import { ViewerToolbar, ToolbarSection, ToolGroup, ToolButton, ViewerChip, ViewerMeta } from "./ViewerToolbar";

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
    <div className="viewer-frame select-text text-xs">
      <ViewerToolbar label="Text controls">
        <ToolbarSection>
          <ViewerChip icon={FileCode}>{ext}</ViewerChip>
          <ViewerMeta>{lines.length.toLocaleString()} {lines.length === 1 ? "line" : "lines"}</ViewerMeta>
          <ViewerMeta>{content.length.toLocaleString()} chars</ViewerMeta>
        </ToolbarSection>
        <ToolbarSection>
          <ToolGroup>
            <ToolButton icon={WrapText} label="Toggle word wrap" text="Wrap" active={wrapLines} onClick={() => setWrapLines(!wrapLines)} />
            <ToolButton icon={copied ? Check : Copy} label="Copy all text" text={copied ? "Copied" : "Copy"} onClick={handleCopy} />
          </ToolGroup>
        </ToolbarSection>
      </ViewerToolbar>

      {/* Code / Text Area */}
      <div className="flex-1 overflow-auto flex font-mono text-[11.5px] leading-6 scrollbar-thin">
        {/* Line Numbers Gutter */}
        <div className="select-none bg-[#0d171a] text-neutral-600 py-3 px-3 text-right border-r border-white/5 shrink-0 sticky left-0 min-w-[44px]">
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
