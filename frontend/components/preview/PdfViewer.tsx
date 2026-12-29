"use client";

import React, { useState, useEffect, useLayoutEffect, useRef, useCallback } from "react";
import type { PDFDocumentProxy, PDFDocumentLoadingTask } from "pdfjs-dist";
import { apiFetch } from "@/lib/api";
import { ChevronLeft, ChevronRight, ZoomIn, ZoomOut, RotateCw, AlertCircle, Download, ExternalLink, RefreshCcw } from "lucide-react";
import PdfPage from "./PdfPage";
import { ViewerToolbar, ToolbarSection, ToolGroup, ToolButton, ToolDivider } from "./ViewerToolbar";

interface PdfViewerProps { src: string; downloadUrl: string; filename: string }
interface Anchor { page: number; fraction: number }
// Full-screen viewers are wide; past this, "fit" pages stop growing so lines stay readable.
const MAX_FIT_WIDTH = 1040;

// A new source gets a fresh reading position, zoom, and document lifecycle.
export default function PdfViewer(props: PdfViewerProps) {
  return <PdfDocumentViewer key={props.src} {...props} />;
}

function PdfDocumentViewer({ src, downloadUrl, filename }: PdfViewerProps) {
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [page, setPage] = useState(1);
  const [pageInput, setPageInput] = useState("1");
  const [zoom, setZoom] = useState(1);
  const [rotation, setRotation] = useState(0);
  const [width, setWidth] = useState(320);
  const [aspect, setAspect] = useState(1.414);
  const scrollRef = useRef<HTMLDivElement>(null);
  const anchor = useRef<Anchor>({ page: 1, fraction: 0 });
  const restoreAnchor = useRef<Anchor | null>(null);
  const frame = useRef<number | null>(null);
  const count = doc?.numPages || 0;

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    let task: PDFDocumentLoadingTask | null = null;
    async function load() {
      try {
        const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs"); // The default build drops older Safari.
        if (cancelled) return;
        pdfjs.GlobalWorkerOptions.workerSrc = "/pdfjs/pdf.worker.min.mjs";
        const response = await apiFetch(src, { signal: controller.signal });
        if (!response.ok) throw new Error(`Unable to load PDF (HTTP ${response.status}).`);
        const data = await response.arrayBuffer();
        if (cancelled) return;
        task = pdfjs.getDocument({ data, wasmUrl: "/pdfjs/" });
        const document = await task.promise;
        const first = await document.getPage(1);
        if (cancelled) return;
        const viewport = first.getViewport({ scale: 1 });
        setAspect(viewport.height / viewport.width);
        anchor.current = { page: 1, fraction: 0 };
        setPage(1);
        setPageInput("1");
        setDoc(document);
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : "This PDF could not be opened.");
      }
    }
    void load();
    return () => {
      cancelled = true;
      controller.abort();
      void task?.destroy().catch(() => {});
    };
  }, [src, attempt]);

  const rememberPosition = useCallback(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const top = scroller.getBoundingClientRect().top + 12;
    const pages = scroller.querySelectorAll<HTMLElement>("[data-pdf-page]");
    // The page crossing the top reading edge, not whichever page last rendered.
    let current = pages[0];
    for (const candidate of pages) {
      if (candidate.getBoundingClientRect().top <= top + 1) current = candidate;
      else break;
    }
    if (!current) return;
    const rect = current.getBoundingClientRect();
    const number = Number(current.dataset.pdfPage);
    if (number !== anchor.current.page) setPageInput(String(number));
    anchor.current = { page: number, fraction: Math.max(0, Math.min(1, (top - rect.top) / Math.max(1, rect.height))) };
    setPage(number);
  }, []);

  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const measure = () => {
      const next = Math.max(1, Math.min(MAX_FIT_WIDTH, scroller.clientWidth - 24));
      if (!scroller.clientWidth) return;
      restoreAnchor.current = { ...anchor.current };
      setWidth(previous => previous === next ? previous : next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const position = restoreAnchor.current;
    const scroller = scrollRef.current;
    if (!position || !scroller) return;
    const node = scroller.querySelector<HTMLElement>(`[data-pdf-page="${position.page}"]`);
    if (node) {
      scroller.scrollTop += node.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 12 + node.getBoundingClientRect().height * position.fraction;
    }
    restoreAnchor.current = null;
  }, [width, zoom, rotation]);

  useEffect(() => () => { if (frame.current !== null) cancelAnimationFrame(frame.current); }, []);
  const onScroll = () => {
    if (frame.current !== null) return;
    frame.current = requestAnimationFrame(() => { frame.current = null; rememberPosition(); });
  };
  const goToPage = (number: number) => {
    const next = Math.max(1, Math.min(count, number));
    const scroller = scrollRef.current;
    const node = scroller?.querySelector<HTMLElement>(`[data-pdf-page="${next}"]`);
    if (!scroller || !node) return;
    scroller.scrollTop += node.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 12;
    anchor.current = { page: next, fraction: 0 };
    setPage(next);
    setPageInput(String(next));
  };
  const changeZoom = (next: number) => {
    rememberPosition();
    restoreAnchor.current = { ...anchor.current };
    setZoom(Math.max(0.5, Math.min(3, Math.round(next * 100) / 100)));
  };
  const submitPage = () => {
    const number = Number(pageInput);
    if (Number.isInteger(number) && number > 0) goToPage(number);
    else setPageInput(String(page));
  };

  const rotate = () => { rememberPosition(); restoreAnchor.current = { ...anchor.current }; setRotation(value => (value + 90) % 360); };

  return <div className="pdf-viewer viewer-frame" aria-label={`PDF viewer: ${filename}`}>
    <ViewerToolbar label="PDF controls">
      <ToolbarSection>
        <ToolGroup label="Pages">
          <ToolButton icon={ChevronLeft} label="Previous page" disabled={!doc || page <= 1} onClick={() => goToPage(page - 1)} />
          <form onSubmit={event => { event.preventDefault(); submitPage(); }} className="pdf-page-jump">
            <label htmlFor="pdf-page-number" className="sr-only">Page number</label>
            <input id="pdf-page-number" type="text" inputMode="numeric" pattern="[0-9]*" value={pageInput} disabled={!doc} onChange={event => setPageInput(event.target.value)} onBlur={submitPage} aria-label="Page number" />
            <span aria-label={`${count} pages`}>/ {count || "—"}</span>
          </form>
          <ToolButton icon={ChevronRight} label="Next page" disabled={!doc || page >= count} onClick={() => goToPage(page + 1)} />
        </ToolGroup>
      </ToolbarSection>
      <ToolbarSection>
        <ToolGroup label="Zoom">
          <ToolButton icon={ZoomOut} label="Zoom out" disabled={!doc || zoom <= 0.5} onClick={() => changeZoom(zoom - 0.25)} />
          <ToolButton className="viewer-tool-readout" label="Fit to width" title="Fit to width" alwaysShowText disabled={!doc} onClick={() => changeZoom(1)} text={zoom === 1 ? "Fit" : `${Math.round(zoom * 100)}%`} />
          <ToolButton icon={ZoomIn} label="Zoom in" disabled={!doc || zoom >= 3} onClick={() => changeZoom(zoom + 0.25)} />
          <ToolDivider />
          <ToolButton icon={RotateCw} label="Rotate clockwise" disabled={!doc} onClick={rotate} />
        </ToolGroup>
      </ToolbarSection>
    </ViewerToolbar>

    <div className="pdf-stage">
    <div ref={scrollRef} className="pdf-scroll-region" tabIndex={0} role="region" aria-label="PDF pages. Scroll to read the document." onScroll={onScroll} onKeyDown={event => {
      if (event.target !== event.currentTarget || !doc) return;
      if (event.key === "ArrowLeft" || event.key === "ArrowRight" || event.key === "Home" || event.key === "End") {
        event.preventDefault();
        goToPage(event.key === "Home" ? 1 : event.key === "End" ? count : page + (event.key === "ArrowRight" ? 1 : -1));
      }
    }}>
      {error ? <div className="pdf-message" role="alert">
        <AlertCircle size={28} className="text-amber-300" />
        <h4>Unable to display this PDF</h4><p>{error}</p>
        <div className="pdf-fallback-actions">
          <button type="button" onClick={() => { setError(""); setDoc(null); setAttempt(value => value + 1); }}><RefreshCcw size={16} />Retry</button>
          <a href={src} target="_blank" rel="noopener noreferrer"><ExternalLink size={16} />Open in new tab</a>
          <a href={downloadUrl} download><Download size={16} />Download</a>
        </div>
      </div> : !doc ? <div className="pdf-page-stack" role="status" aria-label="Opening PDF">
        {[0, 1].map(index => <div key={index} className="pdf-page-skeleton" style={{ width, height: width * aspect }} aria-hidden>
          <span className="skeleton" style={{ width: "46%", height: 14 }} />
          {[92, 86, 95, 70, 88, 64, 90, 78].map((line, row) => <span key={row} className="skeleton" style={{ width: `${line}%` }} />)}
        </div>)}
        <span className="sr-only">Opening PDF…</span>
      </div> : (
        <div className="pdf-page-stack" style={{ width: Math.max(width, width * zoom) }}>
          {Array.from({ length: count }, (_, index) => <PdfPage key={index + 1} doc={doc} number={index + 1} width={width * zoom} aspect={aspect} rotation={rotation} scrollRef={scrollRef} filename={filename} />)}
        </div>
      )}
    </div>
      {doc && <div className="pdf-page-indicator" aria-live="polite">Page {page} of {count}</div>}
    </div>
  </div>;
}
