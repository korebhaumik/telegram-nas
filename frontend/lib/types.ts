export interface FileNode {
  id: number;
  parent_id: number | null;
  name: string;
  path: string;
  size: number;
  mime_type: string | null;
  is_directory: boolean;
  is_trash: boolean;
  created_at: string;
  updated_at: string;
  revision: number;
  original_path?: string | null;
}

export interface BreadcrumbItem {
  id: number;
  name: string;
  path: string;
}

export interface DirectoryResponse {
  current: FileNode;
  breadcrumbs: BreadcrumbItem[];
  items: FileNode[];
}

export interface SearchResponse {
  results: FileNode[];
}

export interface StorageStats {
  total_files: number;
  total_directories: number;
  pending_remote_cleanup: number;
  total_chunks: number;
  total_bytes: number;
}

export interface CacheStats {
  cached_chunks_count: number;
  cached_bytes: number;
  max_cache_bytes: number;
  protected_legacy_chunks?: number;
}

export interface SystemConfig {
  chunk_size_mb: number;
  encryption_mode: "aes_256" | "aes_128" | "none";
  mock_storage: boolean;
  legacy_oversized_chunks?: number;
  maintenance_error?: string | null;
  webdav_url?: string | null;
  webdav_enabled: boolean;
  webdav_port: number;
  webdav_mount_path?: string;
  webdav_standalone_port?: boolean;
  watcher_enabled: boolean;
  sync_folder: string;
}

export interface SystemStatsResponse {
  status: "online" | "degraded" | "offline";
  uptime_seconds: number;
  storage: StorageStats;
  cache: CacheStats;
  config: SystemConfig;
}

export interface UploadTask {
  id: string;
  file: File;
  name: string;
  size: number;
  progress: number;
  status: "queued" | "encrypting" | "uploading" | "completed" | "failed";
  error?: string;
  xhr?: XMLHttpRequest;
}
