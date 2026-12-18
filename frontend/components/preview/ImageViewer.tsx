"use client";

import React, { useEffect, useRef, useState } from "react";
import { ZoomIn, ZoomOut, RotateCw, RotateCcw, Scan, Image as ImageIcon } from "lucide-react";
import { ViewerToolbar, ToolbarSection, ToolGroup, ToolButton, ToolDivider, ViewerChip, ViewerMeta } from "./ViewerToolbar";

interface ImageViewerProps {
  src: string;
  alt: string;
  onError?: () => void;
}

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 6;
const STEP = 1.25;
const clampZoom = (value: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(value * 100) / 100));

export default function ImageViewer({ src, alt, onError }: ImageViewerProps) {
  const [zoom, setZoom] = useState(1);
  const [rotation, setRotation] = useState(0);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [dimensions, setDimensions] = useState<{ width: number; height: number } | null>(null);
  const stage = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; id: number } | null>(null);

  const applyZoom = (next: number) => {
    const value = clampZoom(next);
    setZoom(value);
    if (value <= 1) setOffset({ x: 0, y: 0 });
  };
  const reset = () => { setZoom(1); setRotation(0); setOffset({ x: 0, y: 0 }); };

  // Wheel zoom needs a non-passive listener so the page behind the dialog never scrolls.
  useEffect(() => {
    const node = stage.current;
    if (!node) return;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      const factor = Math.exp(-event.deltaY * (event.ctrlKey ? 0.01 : 0.0025));
      setZoom(previous => {
        const value = clampZoom(previous * factor);
        if (value <= 1) setOffset({ x: 0, y: 0 });
        return value;
      });
    };
    node.addEventListener("wheel", wheel, { passive: false });
    return () => node.removeEventListener("wheel", wheel);
  }, []);

  const pointerDown = (event: React.PointerEvent) => {
    if (zoom <= 1 || event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { x: event.clientX - offset.x, y: event.clientY - offset.y, id: event.pointerId };
    setDragging(true);
  };
  const pointerMove = (event: React.PointerEvent) => {
    if (drag.current?.id !== event.pointerId) return;
    setOffset({ x: event.clientX - drag.current.x, y: event.clientY - drag.current.y });
  };
  const pointerUp = () => { drag.current = null; setDragging(false); };

  return (
    <div className="viewer-frame select-none">
      <ViewerToolbar label="Image controls">
        <ToolbarSection>
          <ViewerChip icon={ImageIcon}>Image</ViewerChip>
          {dimensions
            ? <ViewerMeta>{dimensions.width} × {dimensions.height} px</ViewerMeta>
            : <span className="skeleton h-3 w-24 rounded" aria-hidden />}
        </ToolbarSection>
        <ToolbarSection>
          <ToolGroup label="Zoom">
            <ToolButton icon={ZoomOut} label="Zoom out" disabled={zoom <= MIN_ZOOM} onClick={() => applyZoom(zoom / STEP)} />
            <ToolButton className="viewer-tool-readout" label="Reset to fit" title="Reset to fit" text={`${Math.round(zoom * 100)}%`} alwaysShowText onClick={() => applyZoom(1)} />
            <ToolButton icon={ZoomIn} label="Zoom in" disabled={zoom >= MAX_ZOOM} onClick={() => applyZoom(zoom * STEP)} />
          </ToolGroup>
          <ToolGroup label="Rotate">
            <ToolButton icon={RotateCcw} label="Rotate left" onClick={() => setRotation(value => value - 90)} />
            <ToolButton icon={RotateCw} label="Rotate right" onClick={() => setRotation(value => value + 90)} />
            <ToolDivider />
            <ToolButton icon={Scan} label="Reset view" text="Fit" onClick={reset} />
          </ToolGroup>
        </ToolbarSection>
      </ViewerToolbar>

      <div
        ref={stage}
        className="image-stage checker-bg"
        data-pannable={zoom > 1 || undefined}
        data-dragging={dragging || undefined}
        onPointerDown={pointerDown}
        onPointerMove={pointerMove}
        onPointerUp={pointerUp}
        onPointerCancel={pointerUp}
        onDoubleClick={() => (zoom === 1 ? applyZoom(2) : applyZoom(1))}
      >
        {!dimensions && (
          <div className="image-skeleton skeleton" role="status" aria-label="Loading image">
            <ImageIcon aria-hidden />
          </div>
        )}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={src}
          alt={alt}
          draggable={false}
          onLoad={event => setDimensions({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })}
          onError={onError}
          data-loaded={!!dimensions}
          style={{
            transform: `translate(${offset.x}px, ${offset.y}px) scale(${zoom}) rotate(${rotation}deg)`,
            transition: dragging ? "none" : undefined,
          }}
        />
      </div>
    </div>
  );
}
