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
    return <Folder className={`${className} text-cyan-400 fill-cyan-400/15`} />;
  }

  const mime = item.mime_type?.toLowerCase() || "";
  const ext = item.name.split(".").pop()?.toLowerCase() || "";

  if (mime.startsWith("image/") || ["jpg", "jpeg", "png", "gif", "webp", "svg", "bmp"].includes(ext)) {
    return <ImageIcon className={`${className} text-[#8fe3b9] fill-[#8fe3b9]/10`} />;
  }
  if (mime.startsWith("video/") || ["mp4", "mkv", "webm", "mov", "avi"].includes(ext)) {
    return <Film className={`${className} text-[#9fd8de] fill-[#9fd8de]/10`} />;
  }
  if (mime.startsWith("audio/") || ["mp3", "wav", "ogg", "flac", "m4a", "aac"].includes(ext)) {
    return <Music className={`${className} text-[#c9b8ef] fill-[#c9b8ef]/10`} />;
  }
  if (["zip", "tar", "gz", "rar", "7z", "bz2"].includes(ext)) {
    return <Archive className={`${className} text-[#e9cf94] fill-[#e9cf94]/10`} />;
  }
  if (["py", "ts", "tsx", "js", "jsx", "html", "css", "json", "yaml", "yml", "sh", "sql"].includes(ext)) {
    return <Code className={`${className} text-[#9cc8ec] fill-[#9cc8ec]/10`} />;
  }
  if (mime.includes("pdf") || ext === "pdf") {
    return <FileText className={`${className} text-[#f0a7ad] fill-[#f0a7ad]/10`} />;
  }

  return <File className={`${className} text-neutral-400`} />;
}
