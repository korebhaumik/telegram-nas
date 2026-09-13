"use client";

import React, { useState, useRef } from "react";
import { ZoomIn, ZoomOut, RotateCw, Maximize2, RefreshCcw } from "lucide-react";

interface ImageViewerProps {
  src: string;
  alt: string;
  onError?: () => void;
}

export default function ImageViewer({ src, alt, onError }: ImageViewerProps) {
  const [zoom, setZoom] = useState(1);
  const [rotation, setRotation] = useState(0);
  const [position, setPosition] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const [dragStart, setDragStart] = useState({ x: 0, y: 0 });
  const [dimensions, setDimensions] = useState<{ width: number; height: number } | null>(null);

  const containerRef = useRef<HTMLDivElement>(null);

  const handleZoomIn = () => {
    setZoom((prev) => Math.min(prev + 0.25, 4));
  };

  const handleZoomOut = () => {
    setZoom((prev) => {
      const next = Math.max(prev - 0.25, 0.5);
      if (next === 1) setPosition({ x: 0, y: 0 });
      return next;
    });
  };

  const handleReset = () => {
    setZoom(1);
    setRotation(0);
    setPosition({ x: 0, y: 0 });
  };

  const handleRotate = () => {
    setRotation((prev) => (prev + 90) % 360);
  };

  const handleImageLoad = (e: React.SyntheticEvent<HTMLImageElement>) => {
    const img = e.currentTarget;
    setDimensions({ width: img.naturalWidth, height: img.naturalHeight });
  };

  const handleMouseDown = (e: React.MouseEvent) => {
    if (zoom <= 1) return;
    setIsDragging(true);
    setDragStart({ x: e.clientX - position.x, y: e.clientY - position.y });
  };

  const handleMouseMove = (e: React.MouseEvent) => {
    if (!isDragging) return;
    setPosition({
      x: e.clientX - dragStart.x,
      y: e.clientY - dragStart.y,
    });
  };

  const handleMouseUp = () => {
    setIsDragging(false);
  };

  return (
    <div className="flex flex-col h-full w-full rounded-xl bg-[#090a0f] border border-white/5 overflow-hidden select-none relative">
      {/* Picture Controls Floating Toolbar */}
      <div className="absolute top-3 left-1/2 -translate-x-1/2 z-20 flex items-center gap-1 bg-neutral-950/85 backdrop-blur-md px-3 py-1.5 rounded-full border border-white/10 shadow-2xl text-xs">
        <button
          type="button"
          onClick={handleZoomOut}
          disabled={zoom <= 0.5}
          className="p-1 rounded-md text-neutral-300 hover:text-white hover:bg-white/10 transition-colors disabled:opacity-30"
          title="Zoom Out"
        >
          <ZoomOut className="w-3.5 h-3.5" />
        </button>

        <span className="font-mono text-[11px] text-neutral-400 px-1 min-w-[42px] text-center">
          {Math.round(zoom * 100)}%
        </span>

        <button
          type="button"
          onClick={handleZoomIn}
          disabled={zoom >= 4}
          className="p-1 rounded-md text-neutral-300 hover:text-white hover:bg-white/10 transition-colors disabled:opacity-30"
          title="Zoom In"
        >
          <ZoomIn className="w-3.5 h-3.5" />
        </button>

        <div className="w-px h-3 bg-white/10 mx-0.5" />

        <button
          type="button"
          onClick={handleRotate}
          className="p-1 rounded-md text-neutral-300 hover:text-white hover:bg-white/10 transition-colors"
          title="Rotate 90°"
        >
          <RotateCw className="w-3.5 h-3.5" />
        </button>

        <button
          type="button"
          onClick={handleReset}
          className="p-1 rounded-md text-neutral-300 hover:text-white hover:bg-white/10 transition-colors"
          title="Reset Zoom & Rotation"
        >
          <RefreshCcw className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Dimensions Badge */}
      {dimensions && (
        <div className="absolute bottom-3 right-3 z-20 px-2.5 py-1 rounded-lg bg-neutral-950/80 backdrop-blur-md border border-white/10 text-[11px] font-mono text-neutral-400">
          {dimensions.width} × {dimensions.height} px
        </div>
      )}

      {/* Image Stage Container */}
      <div
        ref={containerRef}
        onMouseDown={handleMouseDown}
        onMouseMove={handleMouseMove}
        onMouseUp={handleMouseUp}
        onMouseLeave={handleMouseUp}
        className={`flex-1 overflow-hidden flex items-center justify-center p-4 checker-bg ${
          zoom > 1 ? (isDragging ? "cursor-grabbing" : "cursor-grab") : "cursor-default"
        }`}
      >
        <div
          style={{
            transform: `translate(${position.x}px, ${position.y}px) scale(${zoom}) rotate(${rotation}deg)`,
            transition: isDragging ? "none" : "transform 0.15s ease-out",
          }}
          className="max-w-full max-h-[70vh] flex items-center justify-center"
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={src}
            alt={alt}
            onLoad={handleImageLoad}
            onError={onError}
            draggable={false}
            className="max-w-full max-h-[70vh] object-contain rounded-lg shadow-2xl pointer-events-none"
          />
        </div>
      </div>
    </div>
  );
}
