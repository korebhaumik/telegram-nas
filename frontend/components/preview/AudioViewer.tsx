"use client";

import React, { useRef } from "react";
import { Play, Pause, RotateCcw, RotateCw, Repeat, Music2, Loader2 } from "lucide-react";
import { FileNode } from "@/lib/types";
import { formatBytes } from "@/lib/utils";
import { useMediaPlayer, useMediaShortcuts } from "./media/useMediaPlayer";
import { SeekBar, VolumeControl, formatRate, formatTime } from "./media/MediaControls";

interface AudioViewerProps {
  item: FileNode;
  streamUrl: string;
  onError?: (err: string) => void;
}

export default function AudioViewer({ item, streamUrl, onError }: AudioViewerProps) {
  const audio = useRef<HTMLAudioElement>(null);
  const { state, events, actions } = useMediaPlayer(audio);
  useMediaShortcuts(actions);

  const dot = item.name.lastIndexOf(".");
  const title = dot > 0 ? item.name.slice(0, dot) : item.name;
  const ext = dot > 0 ? item.name.slice(dot + 1).toUpperCase() : "AUDIO";
  const loading = !state.ready;
  const status = loading ? "Loading" : state.waiting ? "Buffering" : state.playing ? "Playing" : "Paused";

  return (
    <div className="audio-stage" data-playing={state.playing || undefined}>
      <audio
        ref={audio}
        src={streamUrl}
        preload="metadata"
        {...events}
        onError={() => onError?.("Audio unavailable: the file may have changed, the server may be unavailable, or the codec may be unsupported.")}
      />
      <div className="audio-backdrop" aria-hidden />

      <section className="audio-player" aria-label={`Audio player: ${item.name}`} aria-busy={loading}>
        <div className={`audio-art ${loading ? "skeleton" : ""}`} aria-hidden>
          {!loading && <>
            <div className="audio-disc"><span className="audio-disc-label"><Music2 /></span></div>
            <div className="audio-bars">{Array.from({ length: 5 }, (_, index) => <span key={index} />)}</div>
          </>}
        </div>

        <div className="audio-heading">
          <h2 title={item.name}>{title}</h2>
          <p>
            <span className="viewer-chip">{ext}</span>
            <span>{formatBytes(item.size)}</span>
            <span className="audio-status" data-state={status.toLowerCase()} role="status">{status}</span>
          </p>
        </div>

        <div className="audio-timeline">
          {loading ? <span className="skeleton block h-1 w-full rounded-full my-2" aria-hidden /> : (
            <SeekBar time={state.time} duration={state.duration} buffered={state.buffered} onSeek={actions.seek} />
          )}
          <div className="media-times">
            {loading ? <>
              <span className="skeleton h-3 w-9 rounded" aria-hidden />
              <span className="skeleton h-3 w-9 rounded" aria-hidden />
            </> : <>
              <span>{formatTime(state.time)}</span>
              <span>-{formatTime(Math.max(0, state.duration - state.time))}</span>
            </>}
          </div>
        </div>

        <div className="audio-transport">
          <button type="button" className="media-icon-button" aria-label="Loop" title="Loop" aria-pressed={state.loop} onClick={actions.toggleLoop} disabled={loading}>
            <Repeat aria-hidden />
          </button>
          <button type="button" className="media-icon-button media-icon-button-lg" aria-label="Back 10 seconds" title="Back 10 seconds (j)" onClick={() => actions.skip(-10)} disabled={loading}>
            <RotateCcw aria-hidden /><span className="media-skip-label">10</span>
          </button>
          <button type="button" className="media-play" aria-label={state.playing ? "Pause" : "Play"} title={state.playing ? "Pause (space)" : "Play (space)"} onClick={actions.toggle} disabled={loading}>
            {loading || state.waiting ? <Loader2 className="animate-spin" aria-hidden /> : state.playing ? <Pause aria-hidden /> : <Play aria-hidden className="translate-x-[2px]" />}
          </button>
          <button type="button" className="media-icon-button media-icon-button-lg" aria-label="Forward 10 seconds" title="Forward 10 seconds (l)" onClick={() => actions.skip(10)} disabled={loading}>
            <RotateCw aria-hidden /><span className="media-skip-label">10</span>
          </button>
          <button type="button" className="media-icon-button media-rate" aria-label={`Playback speed ${formatRate(state.rate)}`} title="Playback speed" onClick={actions.cycleRate} disabled={loading}>
            {formatRate(state.rate)}
          </button>
        </div>

        <VolumeControl className="audio-volume" volume={state.volume} muted={state.muted} onVolume={actions.setVolume} onToggleMute={actions.toggleMute} />
      </section>
    </div>
  );
}
