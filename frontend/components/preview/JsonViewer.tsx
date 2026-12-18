"use client";

import React, { useState, useMemo } from "react";
import { ViewerToolbar, ToolbarSection, ToolGroup, ToolButton, ViewerChip, ViewerMeta } from "./ViewerToolbar";
import { 
  CheckCircle2, 
  AlertCircle, 
  Copy, 
  Check, 
  ChevronRight, 
  ChevronDown, 
  Code2, 
  ListTree,
  ChevronsUpDown,
  ChevronsDownUp
} from "lucide-react";

interface JsonViewerProps {
  content: string;
}

type JsonValue = null | string | number | boolean | JsonValue[] | { [key: string]: JsonValue };
interface JsonNodeProps {
  name?: string;
  value: JsonValue;
  isLast?: boolean;
  defaultExpanded?: boolean;
  forceExpandAll?: boolean | null;
}

function JsonNode({ name, value, isLast = true, forceExpandAll = null }: JsonNodeProps) {
  const isObject = value !== null && typeof value === "object" && !Array.isArray(value);
  const isArray = Array.isArray(value);
  const isContainer = isObject || isArray;

  const [expanded, setExpanded] = useState(true);

  // Adjust local state when a new global command arrives.
  const [lastCommand, setLastCommand] = useState(forceExpandAll);
  if (forceExpandAll !== lastCommand) {
    setLastCommand(forceExpandAll);
    if (forceExpandAll !== null) setExpanded(forceExpandAll);
  }

  if (!isContainer) {
    let valueElement: React.ReactNode;
    if (typeof value === "string") {
      valueElement = <span className="text-emerald-400">&quot;{value}&quot;</span>;
    } else if (typeof value === "number") {
      valueElement = <span className="text-amber-400 font-mono">{value}</span>;
    } else if (typeof value === "boolean") {
      valueElement = <span className="text-purple-400 font-mono italic">{value ? "true" : "false"}</span>;
    } else if (value === null) {
      valueElement = <span className="text-neutral-500 font-mono italic">null</span>;
    } else {
      valueElement = <span className="text-neutral-300">{String(value)}</span>;
    }

    return (
      <div className="leading-6 hover:bg-white/[0.02] rounded px-1 -mx-1">
        {name !== undefined && (
          <>
            <span className="text-cyan-400 font-medium">&quot;{name}&quot;</span>
            <span className="text-neutral-500 mr-1.5">:</span>
          </>
        )}
        {valueElement}
        {!isLast && <span className="text-neutral-600">,</span>}
      </div>
    );
  }

  const keys = isObject ? Object.keys(value) : [];
  const count = isArray ? value.length : keys.length;
  const openBracket = isArray ? "[" : "{";
  const closeBracket = isArray ? "]" : "}";

  return (
    <div className="leading-6">
      <div 
        onClick={() => setExpanded(!expanded)} 
        className="inline-flex items-center gap-1 cursor-pointer hover:bg-white/[0.04] px-1 -mx-1 rounded select-none group"
      >
        <span className="text-neutral-500 group-hover:text-neutral-200 transition-colors">
          {expanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
        </span>

        {name !== undefined && (
          <>
            <span className="text-cyan-400 font-medium">&quot;{name}&quot;</span>
            <span className="text-neutral-500 mr-1">:</span>
          </>
        )}

        <span className="text-neutral-400 font-mono font-semibold">{openBracket}</span>

        {!expanded && (
          <span className="text-[11px] text-neutral-500 font-mono italic px-1.5 py-0.2 bg-white/5 rounded mx-1">
            {count} {count === 1 ? "item" : "items"}
          </span>
        )}

        {!expanded && <span className="text-neutral-400 font-mono font-semibold">{closeBracket}</span>}
        {!expanded && !isLast && <span className="text-neutral-600">,</span>}
      </div>

      {expanded && (
        <>
          <div className="pl-4 border-l border-white/5 ml-2.5 my-0.5 space-y-0.5">
            {isArray ? (
              value.map((item: JsonValue, idx: number) => (
                <JsonNode
                  key={idx}
                  value={item}
                  isLast={idx === value.length - 1}
                  forceExpandAll={forceExpandAll}
                />
              ))
            ) : (
              keys.map((key: string, idx: number) => (
                <JsonNode
                  key={key}
                  name={key}
                  value={value[key]}
                  isLast={idx === keys.length - 1}
                  forceExpandAll={forceExpandAll}
                />
              ))
            )}
          </div>
          <div className="pl-1 text-neutral-400 font-mono font-semibold">
            {closeBracket}
            {!isLast && <span className="text-neutral-600">,</span>}
          </div>
        </>
      )}
    </div>
  );
}

export default function JsonViewer({ content }: JsonViewerProps) {
  const [copied, setCopied] = useState(false);
  const [viewMode, setViewMode] = useState<"tree" | "raw">("tree");
  const [forceExpandAll, setForceExpandAll] = useState<boolean | null>(null);

  const parseResult = useMemo(() => {
    try {
      const parsed = JSON.parse(content);
      const pretty = JSON.stringify(parsed, null, 2);
      return { ok: true, data: parsed, pretty, error: null };
    } catch (err: unknown) {
      return { ok: false, data: null, pretty: content, error: err instanceof Error ? err.message : "Invalid JSON syntax" };
    }
  }, [content]);

  const handleCopy = async () => {
    try { await navigator.clipboard.writeText(parseResult.pretty); setCopied(true); setTimeout(() => setCopied(false), 2000); }
    catch { alert("Clipboard unavailable; select and copy the text manually."); }
  };

  const handleExpandAll = () => {
    setForceExpandAll(true);
    setTimeout(() => setForceExpandAll(null), 100);
  };

  const handleCollapseAll = () => {
    setForceExpandAll(false);
    setTimeout(() => setForceExpandAll(null), 100);
  };

  return (
    <div className="viewer-frame select-text text-xs">
      <ViewerToolbar label="JSON controls">
        <ToolbarSection>
          {parseResult.ok
            ? <ViewerChip tone="ok" icon={CheckCircle2}>Valid JSON</ViewerChip>
            : <ViewerChip tone="error" icon={AlertCircle}>Syntax error</ViewerChip>}
          <ViewerMeta>{content.length.toLocaleString()} bytes</ViewerMeta>
        </ToolbarSection>

        <ToolbarSection>
          {parseResult.ok && viewMode === "tree" && (
            <ToolGroup label="Tree depth">
              <ToolButton icon={ChevronsUpDown} label="Expand all nodes" text="Expand" onClick={handleExpandAll} />
              <ToolButton icon={ChevronsDownUp} label="Collapse all nodes" text="Collapse" onClick={handleCollapseAll} />
            </ToolGroup>
          )}
          {parseResult.ok && (
            <ToolGroup label="View mode">
              <ToolButton icon={ListTree} label="Tree view" text="Tree" active={viewMode === "tree"} onClick={() => setViewMode("tree")} />
              <ToolButton icon={Code2} label="Raw view" text="Raw" active={viewMode === "raw"} onClick={() => setViewMode("raw")} />
            </ToolGroup>
          )}
          <ToolGroup>
            <ToolButton icon={copied ? Check : Copy} label="Copy JSON to clipboard" text={copied ? "Copied" : "Copy"} onClick={handleCopy} />
          </ToolGroup>
        </ToolbarSection>
      </ViewerToolbar>

      {/* Parse Error Banner */}
      {!parseResult.ok && (
        <div className="p-3 bg-rose-500/10 border-b border-rose-500/20 text-rose-300 text-xs flex items-start gap-2">
          <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
          <div>
            <span className="font-semibold">JSON Parse Warning: </span>
            <span>{parseResult.error}</span>
          </div>
        </div>
      )}

      {/* Content Area */}
      <div className="flex-1 overflow-auto p-4 font-mono text-xs leading-relaxed scrollbar-thin">
        {parseResult.ok && viewMode === "tree" ? (
          <JsonNode value={parseResult.data} forceExpandAll={forceExpandAll} />
        ) : (
          <pre className="text-neutral-200 whitespace-pre-wrap break-all m-0">
            {parseResult.pretty}
          </pre>
        )}
      </div>
    </div>
  );
}
