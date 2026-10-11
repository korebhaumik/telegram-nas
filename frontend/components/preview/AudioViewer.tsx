"use client";

import React, { useState, useEffect, useRef } from "react";
import { 
  Play, 
  Pause, 
  RotateCcw, 
  RotateCw, 
  Volume2, 
  Volume1, 
  VolumeX, 
  Repeat, 
  Music, 
  Loader2, 
  AlertCircle 
} from "lucide-react";
import { FileNode } from "@/lib/types";

interface AudioViewerProps {
  item: FileNode;
  streamUrl: string;
  onError?: (err: string) => void;
}

const SPEED_OPTIONS = [1, 1.25, 1.5, 2];

function formatTime(seconds: number): string {
  if (isNaN(seconds) || seconds < 0) return "0:00";
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  if (h > 0) {
    return `${h}:${m.toString().padStart(2, "0")}:${s.toString().padStart(2, "0")}`;
  }
  return `${m}:${s.toString().padStart(2, "0")}`;
}

export default function AudioViewer({ item, streamUrl, onError }: AudioViewerProps) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(1);
  const [prevVolume, setPrevVolume] = useState(1);
  const [isMuted, setIsMuted] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [isLooping, setIsLooping] = useState(false);
  const [isBuffering, setIsBuffering] = useState(false);
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [scrubValue, setScrubValue] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);

  const ext = item.name.split(".").pop()?.toUpperCase() || "AUDIO";

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.playbackRate = playbackRate;
    audio.loop = isLooping;
    audio.volume = volume;
    audio.muted = isMuted;
  }, [playbackRate, isLooping, volume, isMuted]);

  // Autoplay only when the source changes, not on volume/control changes.
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    const playPromise = audio.play();
    if (playPromise !== undefined) {
      playPromise
        .then(() => setIsPlaying(true))
        .catch(() => {
          // Autoplay blocked by browser policy; wait for user click
          setIsPlaying(false);
        });
    }
    return () => audio.pause();
  }, [streamUrl]);

  const togglePlay = () => {
    const audio = audioRef.current;
    if (!audio) return;

    if (isPlaying) {
      audio.pause();
      setIsPlaying(false);
    } else {
      audio.play().then(() => setIsPlaying(true)).catch((err) => {
        console.error("Playback error:", err);
      });
    }
  };

  const handleSkip = (seconds: number) => {
    const audio = audioRef.current;
    if (!audio) return;
    const target = Math.min(Math.max(0, audio.currentTime + seconds), duration || audio.duration || 0);
    audio.currentTime = target;
    setCurrentTime(target);
  };

  const cycleSpeed = () => {
    const nextIdx = (SPEED_OPTIONS.indexOf(playbackRate) + 1) % SPEED_OPTIONS.length;
    const nextSpeed = SPEED_OPTIONS[nextIdx];
    setPlaybackRate(nextSpeed);
    if (audioRef.current) {
      audioRef.current.playbackRate = nextSpeed;
    }
  };

  const toggleLoop = () => {
    const nextLoop = !isLooping;
    setIsLooping(nextLoop);
    if (audioRef.current) {
      audioRef.current.loop = nextLoop;
    }
  };

  const handleScrubChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = parseFloat(e.target.value);
    setScrubValue(val);
    if (!isScrubbing) setIsScrubbing(true);
  };

  const handleScrubCommit = (val: number) => {
    setIsScrubbing(false);
    setCurrentTime(val);
    if (audioRef.current) {
      audioRef.current.currentTime = val;
    }
  };

  const toggleMute = () => {
    const audio = audioRef.current;
    if (!audio) return;

    if (isMuted) {
      const restored = prevVolume > 0 ? prevVolume : 0.8;
      audio.muted = false;
      audio.volume = restored;
      setVolume(restored);
      setIsMuted(false);
    } else {
      setPrevVolume(volume);
      audio.muted = true;
      audio.volume = 0;
      setVolume(0);
      setIsMuted(true);
    }
  };

  const handleVolumeChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = parseFloat(e.target.value);
    setVolume(val);
    const audio = audioRef.current;
    if (audio) {
      audio.volume = val;
      if (val === 0) {
        audio.muted = true;
        setIsMuted(true);
      } else if (isMuted) {
        audio.muted = false;
        setIsMuted(false);
      }
    }
  };

  const currentDisplayTime = isScrubbing ? scrubValue : currentTime;
  const progressPercent = duration > 0 ? Math.min(100, (currentDisplayTime / duration) * 100) : 0;
  const volumePercent = volume * 100;

  return (
    <div className="flex flex-col w-full rounded-xl bg-[#090a0f] border border-white/5 overflow-hidden select-none text-xs">
      {/* Hidden native audio element */}
      <audio
        ref={audioRef}
        src={streamUrl}
        preload="metadata"
        onTimeUpdate={() => {
          if (!isScrubbing && audioRef.current) {
            setCurrentTime(audioRef.current.currentTime);
          }
        }}
        onLoadedMetadata={() => {
          if (audioRef.current) {
            setDuration(audioRef.current.duration || 0);
          }
        }}
        onDurationChange={() => {
          if (audioRef.current) {
            setDuration(audioRef.current.duration || 0);
          }
        }}
        onWaiting={() => setIsBuffering(true)}
        onPlaying={() => {
          setIsBuffering(false);
          setIsPlaying(true);
        }}
        onPause={() => setIsPlaying(false)}
        onEnded={() => {
          if (!isLooping) setIsPlaying(false);
        }}
        onError={() => {
          const msg = "Audio unavailable: the file may have changed, the server may be unavailable, or the codec may be unsupported.";
          setLoadError(msg);
          onError?.(msg);
        }}
      />

      {/* Sub-toolbar consistent with TextViewer and JsonViewer */}
      <div className="flex items-center justify-between px-4 py-2.5 border-b border-white/5 bg-neutral-900/50 shrink-0 gap-3">
        <div className="flex items-center gap-2 text-neutral-400">
          <Music className="w-3.5 h-3.5 text-cyan-400" />
          <span className="px-1.5 py-0.5 rounded bg-white/5 text-[10px] font-mono text-cyan-300 font-semibold">
            {ext}
          </span>
          <span className="text-neutral-600">•</span>
          <div className="flex items-center gap-1.5 font-mono text-[11px]">
            <span className={`w-1.5 h-1.5 rounded-full ${isPlaying ? "bg-emerald-400 animate-pulse" : "bg-neutral-500"}`} />
            <span className={isPlaying ? "text-emerald-400 font-medium" : "text-neutral-400"}>
              {isBuffering ? "Buffering..." : isPlaying ? "Playing" : "Paused"}
            </span>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {/* Speed Selector */}
          <button
            type="button"
            onClick={cycleSpeed}
            className="px-2 py-1 rounded-lg bg-white/5 hover:bg-white/10 text-neutral-300 hover:text-white text-[11px] font-mono font-medium transition-colors border border-white/5"
            title="Cycle Playback Speed"
          >
            {playbackRate}x
          </button>

          {/* Loop Toggle */}
          <button
            type="button"
            onClick={toggleLoop}
            className={`p-1.5 rounded-lg text-xs font-medium transition-colors border ${
              isLooping
                ? "bg-cyan-500/20 text-cyan-300 border-cyan-500/30"
                : "bg-white/5 text-neutral-400 border-transparent hover:text-white hover:bg-white/10"
            }`}
            title={isLooping ? "Loop Enabled" : "Loop Disabled"}
          >
            <Repeat className="w-3.5 h-3.5" />
          </button>

          {/* Volume with compact slider */}
          <div className="flex items-center gap-1.5 pl-1.5 border-l border-white/5">
            <button
              type="button"
              onClick={toggleMute}
              className="p-1 rounded text-neutral-400 hover:text-white transition-colors"
              title={isMuted ? "Unmute" : "Mute"}
            >
              {isMuted || volume === 0 ? (
                <VolumeX className="w-3.5 h-3.5 text-rose-400" />
              ) : volume < 0.5 ? (
                <Volume1 className="w-3.5 h-3.5" />
              ) : (
                <Volume2 className="w-3.5 h-3.5" />
              )}
            </button>
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={isMuted ? 0 : volume}
              onChange={handleVolumeChange}
              className="w-16 sm:w-20 h-1 rounded-lg appearance-none cursor-pointer bg-white/10 accent-cyan-400 focus:outline-hidden"
              style={{
                background: `linear-gradient(to right, rgb(6, 182, 212) 0%, rgb(6, 182, 212) ${isMuted ? 0 : volumePercent}%, rgba(255,255,255,0.1) ${isMuted ? 0 : volumePercent}%, rgba(255,255,255,0.1) 100%)`
              }}
              title={`Volume: ${Math.round((isMuted ? 0 : volume) * 100)}%`}
            />
          </div>
        </div>
      </div>

      {/* Main Player Area */}
      <div className="p-6 sm:p-8 flex flex-col items-center justify-center gap-6">
        {loadError && (
          <div className="w-full p-3 rounded-xl bg-rose-500/10 border border-rose-500/20 text-rose-300 text-xs flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{loadError}</span>
          </div>
        )}

        {/* Minimal Progress Scrubber */}
        <div className="w-full space-y-2">
          <div className="relative flex items-center group">
            <input
              type="range"
              min={0}
              max={duration || 100}
              step={0.1}
              value={currentDisplayTime}
              onChange={handleScrubChange}
              onPointerUp={(e) => handleScrubCommit(parseFloat(e.currentTarget.value))}
              onPointerCancel={(e) => handleScrubCommit(parseFloat(e.currentTarget.value))}
              onKeyUp={(e) => { if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown", "Enter"].includes(e.key)) handleScrubCommit(parseFloat(e.currentTarget.value)); }}
              className="w-full h-1.5 rounded-lg appearance-none cursor-pointer bg-white/10 accent-cyan-400 focus:outline-hidden group-hover:h-2 transition-all"
              style={{
                background: `linear-gradient(to right, rgb(6, 182, 212) 0%, rgb(6, 182, 212) ${progressPercent}%, rgba(255,255,255,0.1) ${progressPercent}%, rgba(255,255,255,0.1) 100%)`
              }}
            />
          </div>

          <div className="flex justify-between items-center text-[11px] font-mono text-neutral-400 px-0.5">
            <span className="text-cyan-400 font-medium">{formatTime(currentDisplayTime)}</span>
            <span>{duration > 0 ? formatTime(duration) : "--:--"}</span>
          </div>
        </div>

        {/* Playback Controls */}
        <div className="flex items-center justify-center gap-4">
          <button
            type="button"
            onClick={() => handleSkip(-10)}
            className="p-2.5 rounded-xl text-neutral-400 hover:text-white bg-white/5 hover:bg-white/10 border border-white/5 active:scale-95 transition-all"
            title="Skip back 10 seconds"
          >
            <RotateCcw className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={togglePlay}
            className="w-12 h-12 rounded-full bg-cyan-400 text-neutral-950 hover:bg-cyan-300 flex items-center justify-center transition-all shadow-md active:scale-95 cursor-pointer font-semibold"
            title={isPlaying ? "Pause" : "Play"}
          >
            {isBuffering ? (
              <Loader2 className="w-5 h-5 animate-spin" />
            ) : isPlaying ? (
              <Pause className="w-5 h-5 fill-neutral-950" />
            ) : (
              <Play className="w-5 h-5 fill-neutral-950 translate-x-0.5" />
            )}
          </button>

          <button
            type="button"
            onClick={() => handleSkip(10)}
            className="p-2.5 rounded-xl text-neutral-400 hover:text-white bg-white/5 hover:bg-white/10 border border-white/5 active:scale-95 transition-all"
            title="Skip forward 10 seconds"
          >
            <RotateCw className="w-4 h-4" />
          </button>
        </div>
      </div>
    </div>
  );
}
