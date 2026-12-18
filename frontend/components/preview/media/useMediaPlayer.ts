"use client";

import { RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";

export const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];

export interface MediaState {
  playing: boolean;
  time: number;
  duration: number;
  /** End of the buffered range around the playhead, in seconds. */
  buffered: number;
  volume: number;
  muted: boolean;
  rate: number;
  loop: boolean;
  /** Stalled mid-playback, waiting for data. */
  waiting: boolean;
  /** Metadata (duration) is known. */
  ready: boolean;
  /** The first frame can be shown (video). */
  frame: boolean;
}

const initial: MediaState = { playing: false, time: 0, duration: 0, buffered: 0, volume: 1, muted: false, rate: 1, loop: false, waiting: false, ready: false, frame: false };

function bufferedEnd(media: HTMLMediaElement) {
  const ranges = media.buffered;
  for (let index = 0; index < ranges.length; index++) {
    if (ranges.start(index) <= media.currentTime + 0.5 && media.currentTime <= ranges.end(index)) return ranges.end(index);
  }
  return ranges.length ? ranges.end(ranges.length - 1) : 0;
}

/**
 * The media element stays the source of truth: React state only mirrors its events,
 * so mute/volume/rate can never drift out of sync with what is actually playing.
 */
export function useMediaPlayer<T extends HTMLMediaElement>(ref: RefObject<T | null>, { autoPlay = true } = {}) {
  const [state, setState] = useState<MediaState>(initial);
  const patch = useCallback((next: Partial<MediaState>) => setState(previous => ({ ...previous, ...next })), []);

  const sync = useCallback(() => {
    const media = ref.current;
    if (!media) return;
    setState(previous => ({
      ...previous,
      playing: !media.paused && !media.ended,
      time: media.currentTime,
      duration: Number.isFinite(media.duration) ? media.duration : 0,
      buffered: bufferedEnd(media),
      volume: media.volume,
      muted: media.muted,
      rate: media.playbackRate,
      loop: media.loop,
    }));
  }, [ref]);

  useEffect(() => {
    const media = ref.current;
    if (!media) return;
    // Autoplay may be blocked by the browser; the paused UI is the fallback.
    if (autoPlay) media.play().catch(() => {});
    return () => media.pause();
  }, [ref, autoPlay]);

  const events = useMemo(() => ({
    onLoadedMetadata: () => { sync(); patch({ ready: true }); },
    onLoadedData: () => patch({ ready: true, frame: true }),
    onCanPlay: () => patch({ waiting: false, ready: true, frame: true }),
    onWaiting: () => patch({ waiting: true }),
    onPlaying: () => { sync(); patch({ waiting: false }); },
    onDurationChange: sync,
    onTimeUpdate: sync,
    onProgress: sync,
    onVolumeChange: sync,
    onRateChange: sync,
    onPlay: sync,
    onPause: sync,
    onEnded: sync,
    onSeeked: sync,
  }), [sync, patch]);

  const actions = useMemo(() => {
    const media = () => ref.current;
    const seek = (seconds: number) => {
      const node = media();
      if (!node) return;
      const end = Number.isFinite(node.duration) ? node.duration : seconds;
      node.currentTime = Math.max(0, Math.min(end, seconds));
      patch({ time: node.currentTime });
    };
    return {
      toggle: () => {
        const node = media();
        if (!node) return;
        if (node.paused || node.ended) node.play().catch(() => {});
        else node.pause();
      },
      seek,
      skip: (delta: number) => { const node = media(); if (node) seek(node.currentTime + delta); },
      setVolume: (value: number) => {
        const node = media();
        if (!node) return;
        node.volume = Math.max(0, Math.min(1, value));
        node.muted = node.volume === 0;
      },
      toggleMute: () => {
        const node = media();
        if (!node) return;
        if (node.muted || node.volume === 0) {
          if (node.volume === 0) node.volume = 0.8;
          node.muted = false;
        } else node.muted = true;
      },
      cycleRate: () => {
        const node = media();
        if (!node) return;
        const index = SPEEDS.indexOf(node.playbackRate);
        node.playbackRate = SPEEDS[(index === -1 ? SPEEDS.indexOf(1) : index + 1) % SPEEDS.length];
      },
      toggleLoop: () => {
        const node = media();
        if (!node) return;
        node.loop = !node.loop;
        patch({ loop: node.loop });
      },
    };
  }, [ref, patch]);

  return { state, events, actions };
}

export type MediaActions = ReturnType<typeof useMediaPlayer>["actions"];

/** Player keyboard shortcuts while the viewer is open; controls keep their own keys. */
export function useMediaShortcuts(actions: MediaActions, extra: { fullscreen?: () => void } = {}) {
  const latest = useRef({ actions, extra });
  useEffect(() => { latest.current = { actions, extra }; });
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target?.isContentEditable) return;
      const { actions: player, extra: more } = latest.current;
      const onControl = tag === "BUTTON" || tag === "A";
      switch (event.key) {
        case " ":
          if (onControl) return; // the focused control handles its own activation
          event.preventDefault(); player.toggle(); break;
        case "k": player.toggle(); break;
        case "ArrowLeft": case "j": event.preventDefault(); player.skip(event.key === "j" ? -10 : -5); break;
        case "ArrowRight": case "l": event.preventDefault(); player.skip(event.key === "l" ? 10 : 5); break;
        case "m": player.toggleMute(); break;
        case "f": more.fullscreen?.(); break;
      }
    };
    document.addEventListener("keydown", keydown);
    return () => document.removeEventListener("keydown", keydown);
  }, []);
}
