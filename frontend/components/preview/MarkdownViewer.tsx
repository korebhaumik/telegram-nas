"use client";

import React, { useState, useMemo } from "react";
import { marked } from "marked";
import DOMPurify from "dompurify";
import { Copy, Check, Eye, Code, BookOpen } from "lucide-react";
import { ViewerToolbar, ToolbarSection, ToolGroup, ToolButton, ViewerChip, ViewerMeta } from "./ViewerToolbar";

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
    <div className="viewer-frame select-text text-xs">
      <ViewerToolbar label="Markdown controls">
        <ToolbarSection>
          <ViewerChip icon={BookOpen}>MD</ViewerChip>
          <ViewerMeta>{stats.words.toLocaleString()} words</ViewerMeta>
          <ViewerMeta>{stats.lines.toLocaleString()} lines</ViewerMeta>
        </ToolbarSection>
        <ToolbarSection>
          <ToolGroup label="View mode">
            <ToolButton icon={Eye} label="Rendered view" text="Preview" active={viewMode === "rendered"} onClick={() => setViewMode("rendered")} />
            <ToolButton icon={Code} label="Raw view" text="Raw" active={viewMode === "raw"} onClick={() => setViewMode("raw")} />
          </ToolGroup>
          <ToolGroup>
            <ToolButton icon={copied ? Check : Copy} label="Copy markdown" text={copied ? "Copied" : "Copy"} onClick={handleCopy} />
          </ToolGroup>
        </ToolbarSection>
      </ViewerToolbar>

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
