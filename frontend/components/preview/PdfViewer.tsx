"use client";

import React, { useState, useEffect, useRef } from "react";
import { apiFetch } from "@/lib/api";
import type { PDFDocumentProxy, PDFDocumentLoadingTask, RenderTask } from "pdfjs-dist";
import { 
  ChevronLeft, 
  ChevronRight, 
  ZoomIn, 
  ZoomOut, 
  RefreshCcw, 
  Loader2, 
  AlertCircle, 
  Download, 
  ExternalLink 
} from "lucide-react";

interface PdfViewerProps {
  src: string;
  downloadUrl: string;
  filename: string;
}

export default function PdfViewer({ src, downloadUrl, filename }: PdfViewerProps) {
  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [numPages, setNumPages] = useState(0);
  const [zoom, setZoom] = useState(1.0);
  const [loading, setLoading] = useState(true);
  const [pageRendering, setPageRendering] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [viewportWidth, setViewportWidth] = useState(800);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  // Load PDF Document in background using PDF.js
  useEffect(() => {
    let isCancelled = false;
    const controller = new AbortController();
    let loadingTask: PDFDocumentLoadingTask | null = null;
    let loadedDoc: PDFDocumentProxy | null = null;

    async function loadPdf() {
      try {
        setLoading(true);
        setError(null);
        setPdfDoc(null);

        // Dynamically import pdfjs-dist on client side
        const pdfjs = await import("pdfjs-dist");
        pdfjs.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.js";

        if (isCancelled) return;
        const response = await apiFetch(src, { signal: controller.signal });
        if (!response.ok) {
          throw new Error(`Failed to load PDF stream (HTTP ${response.status})`);
        }
        const arrayBuffer = await response.arrayBuffer();

        if (isCancelled) return;
        loadingTask = pdfjs.getDocument({ data: arrayBuffer, isEvalSupported: false });
        const doc = await loadingTask.promise;
        loadedDoc = doc;
        if (isCancelled) { await doc.destroy(); return; }

        if (!isCancelled) {
          setPdfDoc(doc);
          setNumPages(doc.numPages);
          setCurrentPage(1);
          setLoading(false);
        }
      } catch (err: unknown) {
        if (!isCancelled) {
          console.error("PDF.js loading error:", err);
          setError(err instanceof Error ? err.message : "Could not parse or render PDF document.");
          setLoading(false);
        }
      }
    }

    loadPdf();

    return () => {
      isCancelled = true;
      controller.abort();
      void (loadedDoc ? loadedDoc.destroy() : loadingTask?.destroy());
    };
  }, [src]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const observer = new ResizeObserver(() => setViewportWidth(Math.max(1, container.clientWidth - 48)));
    observer.observe(container);
    return () => observer.disconnect();
  }, [loading]);

  // Render current page onto HTML5 Canvas
  useEffect(() => {
    if (!pdfDoc) return;
    let renderTask: RenderTask | null = null;
    let cancelled = false;

    async function renderPage() {
      try {
        setPageRendering(true);
        const page = await pdfDoc!.getPage(currentPage);
        if (cancelled) return;
        const canvas = canvasRef.current;
        if (!canvas) return;

        const containerWidth = viewportWidth;

        // Calculate responsive scale
        const unscaledViewport = page.getViewport({ scale: 1 });
        const fitScale = Math.max(0.6, Math.min(containerWidth / unscaledViewport.width, 1.8));
        const finalScale = fitScale * zoom;

        const viewport = page.getViewport({ scale: finalScale });

        // High-DPI Retina scaling
        const pixelRatio = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
        canvas.width = Math.floor(viewport.width * pixelRatio);
        canvas.height = Math.floor(viewport.height * pixelRatio);
        canvas.style.width = `${Math.floor(viewport.width)}px`;
        canvas.style.height = `${Math.floor(viewport.height)}px`;

        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        ctx.scale(pixelRatio, pixelRatio);

        renderTask = page.render({
          canvasContext: ctx,
          viewport: viewport,
        });

        await renderTask.promise;
        if (!cancelled) setPageRendering(false);
      } catch (err: unknown) {
        if (!(err instanceof Error && err.name === "RenderingCancelledException")) {
          console.error("PDF page render error:", err);
        }
        if (!cancelled) { setPageRendering(false); setError(err instanceof Error ? err.message : "PDF rendering failed"); }
      }
    }

    renderPage();

    return () => {
      cancelled = true;
      if (renderTask) {
        renderTask.cancel();
      }
    };
  }, [pdfDoc, currentPage, zoom, viewportWidth]);

  const handlePrevPage = () => {
    setCurrentPage((prev) => Math.max(prev - 1, 1));
  };

  const handleNextPage = () => {
    setCurrentPage((prev) => Math.min(prev + 1, numPages));
  };

  const handleZoomIn = () => {
    setZoom((prev) => Math.min(prev + 0.2, 2.5));
  };

  const handleZoomOut = () => {
    setZoom((prev) => Math.max(prev - 0.2, 0.6));
  };

  const handleResetZoom = () => {
    setZoom(1.0);
  };

  if (error) {
    return (
      <div className="flex-1 w-full h-full flex flex-col items-center justify-center p-8 text-center max-w-md mx-auto">
        <div className="w-14 h-14 rounded-2xl bg-amber-500/10 border border-amber-500/20 flex items-center justify-center text-amber-400 mb-4 shadow-[0_0_30px_rgba(245,158,11,0.2)]">
          <AlertCircle className="w-7 h-7" />
        </div>
        <h4 className="text-sm font-semibold text-white mb-1">Could Not Display PDF</h4>
        <p className="text-xs text-neutral-400 mt-1 leading-relaxed">
          {error}
        </p>
        <div className="mt-6 flex items-center gap-3">
          <a
            href={src}
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold text-black bg-cyan-400 hover:bg-cyan-300 transition-all shadow-md"
          >
            <ExternalLink className="w-3.5 h-3.5" />
            <span>Open in New Tab</span>
          </a>
          <a
            href={downloadUrl}
            download
            className="flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-medium text-neutral-200 bg-neutral-900 border border-white/10 hover:bg-neutral-800 transition-all"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Download</span>
          </a>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full w-full rounded-xl bg-[#090a0f] border border-white/5 overflow-hidden select-none relative text-xs">
      {/* PDF Controls Floating Toolbar */}
      <div className="flex items-center justify-between px-3.5 py-2 border-b border-white/5 bg-neutral-900/60 select-none shrink-0 gap-2 flex-wrap">
        {/* Page Navigation */}
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={handlePrevPage}
            disabled={currentPage <= 1 || loading}
            className="p-1 rounded-lg text-neutral-300 hover:text-white hover:bg-white/10 transition-colors disabled:opacity-30 disabled:pointer-events-none"
            title="Previous Page"
          >
            <ChevronLeft className="w-4 h-4" />
          </button>

          <span className="font-mono text-xs text-neutral-300 px-1">
            {loading ? "..." : `${currentPage} / ${numPages}`}
          </span>

          <button
            type="button"
            onClick={handleNextPage}
            disabled={currentPage >= numPages || loading}
            className="p-1 rounded-lg text-neutral-300 hover:text-white hover:bg-white/10 transition-colors disabled:opacity-30 disabled:pointer-events-none"
            title="Next Page"
          >
            <ChevronRight className="w-4 h-4" />
          </button>
        </div>

        {/* Zoom Controls */}
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={handleZoomOut}
            disabled={zoom <= 0.6 || loading}
            className="p-1 rounded-md text-neutral-300 hover:text-white hover:bg-white/10 transition-colors disabled:opacity-30"
            title="Zoom Out"
          >
            <ZoomOut className="w-3.5 h-3.5" />
          </button>

          <span className="font-mono text-[11px] text-neutral-400 px-1 min-w-[38px] text-center">
            {Math.round(zoom * 100)}%
          </span>

          <button
            type="button"
            onClick={handleZoomIn}
            disabled={zoom >= 2.5 || loading}
            className="p-1 rounded-md text-neutral-300 hover:text-white hover:bg-white/10 transition-colors disabled:opacity-30"
            title="Zoom In"
          >
            <ZoomIn className="w-3.5 h-3.5" />
          </button>

          <div className="w-px h-3 bg-white/10 mx-0.5" />

          <button
            type="button"
            onClick={handleResetZoom}
            disabled={loading}
            className="p-1 rounded-md text-neutral-300 hover:text-white hover:bg-white/10 transition-colors"
            title="Reset Zoom"
          >
            <RefreshCcw className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Canvas Viewport */}
      <div 
        ref={containerRef}
        className="flex-1 overflow-auto p-4 flex flex-col items-center justify-start bg-neutral-950 scrollbar-thin relative min-h-0"
      >
        {loading ? (
          <div className="my-auto flex flex-col items-center justify-center gap-3 text-neutral-400 py-12">
            <Loader2 className="w-7 h-7 animate-spin text-cyan-400" />
            <span className="font-mono text-xs">Rendering PDF document...</span>
          </div>
        ) : (
          <div className="relative shadow-2xl rounded-lg overflow-hidden bg-white">
            <canvas ref={canvasRef} className="block" aria-label={`${filename}, page ${currentPage}`} />
            {pageRendering && (
              <div className="absolute top-2 right-2 p-1.5 rounded-lg bg-black/60 backdrop-blur-sm text-cyan-400">
                <Loader2 className="w-4 h-4 animate-spin" />
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
