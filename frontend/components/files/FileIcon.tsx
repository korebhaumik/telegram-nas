import React from "react";
import { 
  Folder, 
  FileText, 
  Image as ImageIcon, 
  Film, 
  Music, 
  Archive, 
  Code, 
  File
} from "lucide-react";
import { FileNode } from "@/lib/types";

interface FileIconProps {
  item: FileNode;
  className?: string;
}

export default function FileIcon({ item, className = "w-6 h-6" }: FileIconProps) {
  if (item.is_directory) {
    return <Folder className={`${className} text-cyan-400 fill-cyan-400/20`} />;
  }

  const mime = item.mime_type?.toLowerCase() || "";
  const ext = item.name.split(".").pop()?.toLowerCase() || "";

  if (mime.startsWith("image/") || ["jpg", "jpeg", "png", "gif", "webp", "svg", "bmp"].includes(ext)) {
    return <ImageIcon className={`${className} text-emerald-400 fill-emerald-400/10`} />;
  }
  if (mime.startsWith("video/") || ["mp4", "mkv", "webm", "mov", "avi"].includes(ext)) {
    return <Film className={`${className} text-indigo-400 fill-indigo-400/10`} />;
  }
  if (mime.startsWith("audio/") || ["mp3", "wav", "ogg", "flac", "m4a", "aac"].includes(ext)) {
    return <Music className={`${className} text-fuchsia-400 fill-fuchsia-400/10`} />;
  }
  if (["zip", "tar", "gz", "rar", "7z", "bz2"].includes(ext)) {
    return <Archive className={`${className} text-amber-400 fill-amber-400/10`} />;
  }
  if (["py", "ts", "tsx", "js", "jsx", "html", "css", "json", "yaml", "yml", "sh", "sql"].includes(ext)) {
    return <Code className={`${className} text-sky-400 fill-sky-400/10`} />;
  }
  if (mime.includes("pdf") || ext === "pdf") {
    return <FileText className={`${className} text-rose-400 fill-rose-400/10`} />;
  }

  return <File className={`${className} text-neutral-400`} />;
}
