import { ArrowUpRight, Folder, File, Shield } from "lucide-react";
import { FileNode } from "@/lib/types";
import { formatBytes } from "@/lib/utils";
import LogoMark from "./LogoMark";

export default function VaultIntro({ items, path = "/", query = "", loading = false, error = false, trash = false }: { items: FileNode[]; path?: string; query?: string; loading?: boolean; error?: boolean; trash?: boolean }) {
  const folders = items.filter(item => item.is_directory).length;
  const size = items.reduce((sum, item) => sum + (item.is_directory ? 0 : item.size), 0);
  const title = query ? "Found in your orbit." : trash ? "Room for a fresh start." : path === "/Inbox" ? "Straight from Telegram." : path === "/" ? "Your world. In orbit." : path.split("/").filter(Boolean).pop();
  return (
    <section className="vault-intro" aria-label="Directory overview">
      <div className="intro-copy">
        <p className="eyebrow"><span />{trash ? "THE RECOVERY SPACE" : "YOUR PERSONAL CLOUD"}</p>
        <h1>{title}</h1>
        <p className="intro-description">{query ? `Search results for “${query}”` : trash ? "A second chance for the things you let go. Restore or delete them for good." : "A little space for everything that matters. Managed by your NAS, backed by Telegram."}</p>
        <div className="intro-stats">
          {loading || error ? <span><Shield size={14} />{error ? "Connection needs attention" : "Opening your vault…"}</span> : <><span><Folder size={14} />{folders} folders</span><span><File size={14} />{items.length - folders} files</span><span className="stat-size">{formatBytes(size)} in this view<ArrowUpRight size={14} /></span></>}
        </div>
      </div>
      <div className="vault-orbit" aria-hidden="true"><div className="orbit-ring ring-one" /><div className="orbit-ring ring-two" /><div className="orbit-ring ring-three" /><div className="orbit-core"><LogoMark className="h-14 w-14" /></div><span className="orbit-satellite" /><span className="orbit-label">PRIVATE BY DESIGN</span></div>
    </section>
  );
}
