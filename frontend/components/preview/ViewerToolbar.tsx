"use client";

import React, { ButtonHTMLAttributes, ReactNode } from "react";
import type { LucideIcon } from "lucide-react";

/** One toolbar language for every file viewer: info on the left, controls on the right. */
export function ViewerToolbar({ label, children }: { label: string; children: ReactNode }) {
  return <div className="viewer-toolbar" role="toolbar" aria-label={label}>{children}</div>;
}

export function ToolbarSection({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <div className={`viewer-toolbar-section ${className}`}>{children}</div>;
}

/** A pill that holds related controls, such as zoom out / level / zoom in. */
export function ToolGroup({ children, label }: { children: ReactNode; label?: string }) {
  return <div className="viewer-tool-group" role={label ? "group" : undefined} aria-label={label}>{children}</div>;
}

interface ToolButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children"> {
  icon?: LucideIcon;
  label: string;
  /** Visible text; hidden on narrow screens unless `alwaysShowText`. */
  text?: ReactNode;
  alwaysShowText?: boolean;
  /** Set for toggles so assistive tech hears the pressed state. */
  active?: boolean;
}

export function ToolButton({ icon: Icon, label, text, alwaysShowText, active, className = "", title, ...rest }: ToolButtonProps) {
  return (
    <button
      type="button"
      aria-label={label}
      title={title ?? label}
      aria-pressed={active}
      className={`viewer-tool ${className}`}
      {...rest}
    >
      {Icon && <Icon aria-hidden />}
      {text !== undefined && <span className={alwaysShowText ? "" : "viewer-tool-text"}>{text}</span>}
    </button>
  );
}

export function ToolDivider() {
  return <span className="viewer-tool-divider" aria-hidden />;
}

export function ViewerChip({ children, tone, icon: Icon }: { children: ReactNode; tone?: "ok" | "error"; icon?: LucideIcon }) {
  return <span className="viewer-chip" data-tone={tone}>{Icon && <Icon aria-hidden />}{children}</span>;
}

export function ViewerMeta({ children }: { children: ReactNode }) {
  return <span className="viewer-meta">{children}</span>;
}
