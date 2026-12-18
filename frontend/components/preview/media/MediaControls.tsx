"use client";

import React, { CSSProperties, useState } from "react";
import { Volume1, Volume2, VolumeX } from "lucide-react";

export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}

const COMMIT_KEYS = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown", "Enter"];

interface SeekBarProps {
  time: number;
  duration: number;
  buffered: number;
  onSeek: (seconds: number) => void;
  disabled?: boolean;
}

/**
 * A native range for keyboard and screen-reader support, styled as a timeline.
 * Dragging previews locally and seeks once on release, so a scrub is one stream request.
 */
export function SeekBar({ time, duration, buffered, onSeek, disabled }: SeekBarProps) {
  const [scrub, setScrub] = useState<number | null>(null);
  const value = scrub ?? time;
  const percent = duration > 0 ? Math.min(100, (value / duration) * 100) : 0;
  const loaded = duration > 0 ? Math.min(100, (buffered / duration) * 100) : 0;
  const commit = (input: HTMLInputElement) => {
    if (scrub === null) return;
    setScrub(null);
    onSeek(parseFloat(input.value));
  };
  return (
    <input
      type="range"
      className="media-range"
      min={0}
      max={duration || 0}
      step="any"
      value={value}
      disabled={disabled || !duration}
      aria-label="Seek"
      aria-valuetext={`${formatTime(value)} of ${formatTime(duration)}`}
      style={{ "--fill": `${percent}%`, "--buffer": `${Math.max(percent, loaded)}%` } as CSSProperties}
      onChange={event => setScrub(parseFloat(event.target.value))}
      onPointerUp={event => commit(event.currentTarget)}
      onPointerCancel={event => commit(event.currentTarget)}
      onKeyUp={event => { if (COMMIT_KEYS.includes(event.key)) commit(event.currentTarget); }}
      onBlur={event => commit(event.currentTarget)}
    />
  );
}

interface VolumeControlProps {
  volume: number;
  muted: boolean;
  onVolume: (value: number) => void;
  onToggleMute: () => void;
  className?: string;
}

export function VolumeControl({ volume, muted, onVolume, onToggleMute, className = "" }: VolumeControlProps) {
  const level = muted ? 0 : volume;
  const Icon = level === 0 ? VolumeX : level < 0.5 ? Volume1 : Volume2;
  return (
    <div className={`media-volume ${className}`}>
      <button type="button" className="media-icon-button" onClick={onToggleMute} aria-label={muted ? "Unmute" : "Mute"} title={muted ? "Unmute (m)" : "Mute (m)"}>
        <Icon aria-hidden />
      </button>
      <input
        type="range"
        className="media-range media-range-volume"
        min={0}
        max={1}
        step={0.05}
        value={level}
        aria-label="Volume"
        aria-valuetext={`${Math.round(level * 100)}%`}
        style={{ "--fill": `${level * 100}%`, "--buffer": `${level * 100}%` } as CSSProperties}
        onChange={event => onVolume(parseFloat(event.target.value))}
      />
    </div>
  );
}

export function formatRate(rate: number) {
  return `${rate}×`;
}
