"use client";

import React, { useEffect, useLayoutEffect, useRef, useState, RefObject } from "react";
import type { PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import { AlertCircle, Loader2 } from "lucide-react";

interface PdfPageProps {
  doc: PDFDocumentProxy;
  number: number;
  width: number;
  aspect: number;
  rotation: number;
  scrollRef: RefObject<HTMLDivElement | null>;
  filename: string;
}

/** Keep lightweight page placeholders, but allocate canvases only near the viewport. */
export default function PdfPage({ doc, number, width, aspect, rotation, scrollRef, filename }: PdfPageProps) {
  const shell = useRef<HTMLDivElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const [nearby, setNearby] = useState(false);
  const [pageAspect, setPageAspect] = useState(aspect);
  const [rendering, setRendering] = useState(true);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const layoutAdjustment = useRef(0);

  // Mixed-size pages may reveal a different aspect ratio when first loaded.
  // Compensate changes above the reading edge so the reader doesn't jump.
  useLayoutEffect(() => {
    if (scrollRef.current && layoutAdjustment.current) scrollRef.current.scrollTop += layoutAdjustment.current;
    layoutAdjustment.current = 0;
  }, [pageAspect, scrollRef]);

  useEffect(() => {
    const node = shell.current;
    if (!node) return;
    const observer = new IntersectionObserver(entries => {
      setNearby(entries.some(entry => entry.isIntersecting));
    }, { root: scrollRef.current, rootMargin: "700px 0px" });
    observer.observe(node);
    return () => observer.disconnect();
  }, [scrollRef]);

  useEffect(() => {
    const host = surface.current;
    if (!nearby || !host) return;
    let cancelled = false;
    let task: RenderTask | null = null;
    setRendering(true);
    setError("");
    async function render() {
      try {
        const page = await doc.getPage(number);
        if (cancelled) return;
        const pageRotation = (page.rotate + rotation) % 360;
        const unscaled = page.getViewport({ scale: 1, rotation: pageRotation });
        const nextAspect = rotation % 180 ? unscaled.width / unscaled.height : unscaled.height / unscaled.width;
        const rect = shell.current?.getBoundingClientRect();
        const scroller = scrollRef.current;
        const nextHeight = width * (rotation % 180 ? 1 / nextAspect : nextAspect);
        if (rect && scroller && rect.height > 0) {
          const above = Math.max(0, Math.min(rect.height, scroller.getBoundingClientRect().top + 12 - rect.top));
          layoutAdjustment.current = above * (nextHeight / rect.height - 1);
        }
        setPageAspect(nextAspect);
        const viewport = page.getViewport({ scale: width / unscaled.width, rotation: pageRotation });
        // Cap pixel density/memory on mobile and for unusually large PDF pages.
        const ratio = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(8_000_000 / (viewport.width * viewport.height)), 8192 / Math.max(viewport.width, viewport.height));
        // Each task owns a detached canvas: cancelled zoom/resize tasks cannot
        // collide with a new render on the same canvas or publish stale content.
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.floor(viewport.width * ratio));
        canvas.height = Math.max(1, Math.floor(viewport.height * ratio));
        canvas.style.width = "100%";
        canvas.style.height = "100%";
        canvas.setAttribute("role", "img");
        canvas.setAttribute("aria-label", `${filename}, page ${number}`);
        const context = canvas.getContext("2d");
        if (!context) throw new Error("Canvas rendering is not available in this browser.");
        task = page.render({ canvas, canvasContext: context, viewport, transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0] });
        await task.promise;
        if (cancelled) { canvas.width = canvas.height = 0; return; }
        host!.replaceChildren(canvas);
        setRendering(false);
      } catch (err) {
        if (cancelled || (err instanceof Error && err.name === "RenderingCancelledException")) return;
        setError(err instanceof Error ? err.message : "This page could not be rendered.");
        setRendering(false);
      }
    }
    void render();
    return () => {
      cancelled = true;
      task?.cancel();
      const canvas = host.querySelector("canvas");
      if (canvas) canvas.width = canvas.height = 0;
      host.replaceChildren();
    };
  }, [doc, number, width, rotation, nearby, attempt, filename, scrollRef]);

  const effectiveAspect = rotation % 180 ? 1 / pageAspect : pageAspect;
  return <div ref={shell} data-pdf-page={number} className="pdf-page" style={{ width, height: width * effectiveAspect }} aria-label={`Page ${number}`}>
    <div ref={surface} className="pdf-page-surface" />
    {nearby && error ? <div className="pdf-page-error" role="alert"><AlertCircle size={20} /><p>Page {number} couldn’t be displayed.</p><p className="pdf-error-detail">{error}</p><button type="button" onClick={() => setAttempt(value => value + 1)}>Retry page</button></div> : nearby && rendering ? <div className="pdf-page-loading" role="status"><Loader2 size={18} className="animate-spin" /><span>Page {number}</span></div> : !nearby ? <span className="pdf-page-placeholder">Page {number}</span> : null}
  </div>;
}
