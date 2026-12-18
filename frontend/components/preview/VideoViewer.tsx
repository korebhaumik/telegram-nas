"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { Play, Pause, RotateCcw, RotateCw, Repeat, Maximize, Minimize, PictureInPicture2, Loader2, Film } from "lucide-react";
import { useMediaPlayer, useMediaShortcuts } from "./media/useMediaPlayer";
import { SeekBar, VolumeControl, formatRate, formatTime } from "./media/MediaControls";

interface VideoViewerProps {
  src: string;
  mime: string;
  title: string;
  onError?: (message: string) => void;
}

type IOSVideo = HTMLVideoElement & { webkitEnterFullscreen?: () => void };
const HIDE_AFTER_MS = 2600;

export default function VideoViewer({ src, mime, title, onError }: VideoViewerProps) {
  const shell = useRef<HTMLDivElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const { state, events, actions } = useMediaPlayer(video);
  const [idle, setIdle] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [pipSupported] = useState(() => typeof document !== "undefined" && !!document.pictureInPictureEnabled);
  const hideTimer = useRef<number | undefined>(undefined);
  const revealTap = useRef(false);

  const wake = useCallback(() => {
    setIdle(false);
    window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => setIdle(true), HIDE_AFTER_MS);
  }, []);
  useEffect(() => () => window.clearTimeout(hideTimer.current), []);

  useEffect(() => {
    const change = () => setFullscreen(!!shell.current && document.fullscreenElement === shell.current);
    document.addEventListener("fullscreenchange", change);
    return () => document.removeEventListener("fullscreenchange", change);
  }, []);

  const toggleFullscreen = useCallback(() => {
    const node = shell.current;
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    else if (node?.requestFullscreen) void node.requestFullscreen().catch(() => {});
    else (video.current as IOSVideo | null)?.webkitEnterFullscreen?.(); // iPhone Safari
  }, []);

  const togglePip = () => {
    const node = video.current;
    if (!node) return;
    if (document.pictureInPictureElement) void document.exitPictureInPicture().catch(() => {});
    else void node.requestPictureInPicture().catch(() => {});
  };

  useMediaShortcuts(actions, { fullscreen: toggleFullscreen });

  const controlsHidden = idle && state.playing;
  const loading = !state.frame;

  return (
    <div
      ref={shell}
      className="video-shell"
      data-controls={controlsHidden ? "hidden" : "shown"}
      onPointerMove={wake}
      onPointerDown={event => { revealTap.current = event.pointerType !== "mouse" && controlsHidden; wake(); }}
      onFocus={wake}
    >
      <video
        ref={video}
        className="video-element"
        playsInline
        preload="metadata"
        {...events}
        onPlay={() => { events.onPlay(); wake(); }}
        onClick={() => { if (!revealTap.current) actions.toggle(); revealTap.current = false; }}
        onDoubleClick={toggleFullscreen}
        onError={() => onError?.("Playback failed: the file may have changed, the server may be unavailable, or the codec may be unsupported.")}
        aria-label={title}
      >
        <source src={src} type={mime} />
      </video>

      {loading && (
        <div className="video-skeleton" role="status" aria-label="Loading video">
          <div className="video-skeleton-frame skeleton"><Film aria-hidden /></div>
        </div>
      )}

      {!loading && state.waiting && <div className="video-center" aria-hidden><span className="video-spinner"><Loader2 className="animate-spin" /></span></div>}
      {!loading && !state.playing && !state.waiting && (
        <div className="video-center">
          <button type="button" className="video-big-play" aria-label="Play" onClick={actions.toggle}><Play aria-hidden /></button>
        </div>
      )}

      <div className="video-controls" onPointerDown={event => event.stopPropagation()}>
        <SeekBar time={state.time} duration={state.duration} buffered={state.buffered} onSeek={actions.seek} disabled={!state.ready} />
        <div className="video-control-row">
          <div className="video-control-group">
            <button type="button" className="media-icon-button" aria-label={state.playing ? "Pause" : "Play"} title={state.playing ? "Pause (k)" : "Play (k)"} onClick={actions.toggle} disabled={!state.ready}>
              {state.playing ? <Pause aria-hidden /> : <Play aria-hidden />}
            </button>
            <button type="button" className="media-icon-button" aria-label="Back 10 seconds" title="Back 10 seconds (j)" onClick={() => actions.skip(-10)} disabled={!state.ready}><RotateCcw aria-hidden /></button>
            <button type="button" className="media-icon-button" aria-label="Forward 10 seconds" title="Forward 10 seconds (l)" onClick={() => actions.skip(10)} disabled={!state.ready}><RotateCw aria-hidden /></button>
            <VolumeControl className="video-volume" volume={state.volume} muted={state.muted} onVolume={actions.setVolume} onToggleMute={actions.toggleMute} />
            <span className="video-time">
              {state.ready
                ? <>{formatTime(state.time)}<span className="text-neutral-500"> / {formatTime(state.duration)}</span></>
                : <span className="skeleton inline-block h-3 w-20 rounded align-middle" aria-hidden />}
            </span>
          </div>
          <div className="video-control-group">
            <button type="button" className="media-icon-button media-rate" aria-label={`Playback speed ${formatRate(state.rate)}`} title="Playback speed" onClick={actions.cycleRate} disabled={!state.ready}>{formatRate(state.rate)}</button>
            <button type="button" className="media-icon-button" aria-label="Loop" title="Loop" aria-pressed={state.loop} onClick={actions.toggleLoop}><Repeat aria-hidden /></button>
            {pipSupported && <button type="button" className="media-icon-button video-pip" aria-label="Picture in picture" title="Picture in picture" onClick={togglePip} disabled={!state.ready}><PictureInPicture2 aria-hidden /></button>}
            <button type="button" className="media-icon-button" aria-label={fullscreen ? "Exit full screen" : "Full screen"} title={fullscreen ? "Exit full screen (f)" : "Full screen (f)"} onClick={toggleFullscreen}>
              {fullscreen ? <Minimize aria-hidden /> : <Maximize aria-hidden />}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
