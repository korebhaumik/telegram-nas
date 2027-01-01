/**
 * The only code that deletes stored data from Telegram for good. A blob goes only if, right before the request,
 * no file, backup, running upload or reader needs it.
 */
import type { Cache } from "./cache";
import { type Store, timestamp } from "./db";
import type { Telegram } from "./telegram";

interface Row {
  id: number;
  tg_file_id: string;
  tg_message_id: number | null;
  attempts: number;
}

const PER_PASS = 20;
const DAY_S = 86_400;

export class Cleanup {
  constructor(private readonly store: Store, private readonly telegram: Telegram, private readonly cache: Cache) {}

  private verdict(blob: string): "leased" | "needed" | "unused" {
    const { leased, needed } = this.store.get<{ leased: number; needed: number }>(`SELECT
      EXISTS (SELECT 1 FROM read_leases l, json_each(l.blobs) b WHERE l.expires_at > ?2 AND b.value = ?1) AS leased,
      EXISTS (SELECT 1 FROM file_chunks WHERE tg_file_id = ?1) OR EXISTS (SELECT 1 FROM backup_references WHERE tg_file_id = ?1)
        OR EXISTS (SELECT 1 FROM upload_jobs j, json_each(j.manifest) e WHERE j.status <> 'complete' AND json_extract(e.value, '$.tg_file_id') = ?1) AS needed`, blob, timestamp())!;
    return leased ? "leased" : needed ? "needed" : "unused";
  }

  /** One pass over the queue. Deletions that Telegram refuses are tried again, less and less often. */
  async run(signal: AbortSignal): Promise<void> {
    const due = this.store.all<Row>("SELECT * FROM remote_cleanup WHERE next_attempt_at IS NULL OR next_attempt_at <= ? ORDER BY attempts, id LIMIT ?", timestamp(), PER_PASS);
    const postpone = (row: Row, seconds: number) => this.store.run("UPDATE remote_cleanup SET next_attempt_at = ? WHERE id = ?", timestamp(Date.now() + seconds * 1000), row.id);
    for (const row of due) {
      if (signal.aborted) return;
      const verdict = this.verdict(row.tg_file_id); // Nothing may be awaited between this and the request.
      if (verdict === "leased") postpone(row, 120);
      else if (verdict === "needed") this.store.run("DELETE FROM remote_cleanup WHERE id = ?", row.id);
      else if (await this.telegram.delete(row.tg_file_id, row.tg_message_id)) {
        this.store.run("DELETE FROM remote_cleanup WHERE id = ?", row.id);
        await this.cache.remove(row.tg_file_id);
      } else {
        const attempts = row.attempts + 1;
        this.store.run("UPDATE remote_cleanup SET attempts = ?, last_error = ? WHERE id = ?", attempts, "Remote deletion unavailable (Telegram may refuse messages older than 48 hours)", row.id);
        postpone(row, Math.min(DAY_S, 2 ** Math.min(attempts, 17)));
      }
    }
    this.store.run("DELETE FROM read_leases WHERE expires_at <= ?", timestamp());
    this.store.run("DELETE FROM upload_jobs WHERE updated_at < ? AND (status = 'complete' OR (status = 'cancelled' AND target_path = ''))", timestamp(Date.now() - DAY_S * 1000));
  }
}
