import Database from "better-sqlite3";
import { chmodSync, existsSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { t } from "@/lib/i18n-core";
import { emitNamedEvent } from "@/server/events/named-events";
import { RuntimeHttpError } from "./types";

/** OpenCode v2 moved provider logins from auth.json into its credential table. */
export function bridgeOpenCodeCredentials(sourcePath: string, targetPath: string) {
  if (!existsSync(sourcePath) || resolve(sourcePath) === resolve(targetPath)) return;
  if (existsSync(targetPath) && realpathSync(sourcePath) === realpathSync(targetPath)) return;
  let source: Database.Database | undefined;
  let target: Database.Database | undefined;
  try {
    source = new Database(sourcePath, { readonly: true, fileMustExist: true });
    const schema = source.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='credential'").get() as { sql: string } | undefined;
    if (!schema) return; // OpenCode v1 continues through the auth.json bridge.
    const columns = ["id", "integration_id", "label", "value", "connector_id", "method_id", "active", "time_created", "time_updated"];
    const quoted = columns.map(column => `"${column}"`).join(", ");
    const rows = source.prepare(`SELECT ${quoted} FROM credential WHERE integration_id IS NOT NULL`).all() as Record<string, unknown>[];
    if (rows.length === 0) return;
    mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
    target = new Database(targetPath);
    chmodSync(targetPath, 0o600);
    target.exec(schema.sql.replace(/^CREATE TABLE\s+/i, "CREATE TABLE IF NOT EXISTS "));
    const byIntegration = target.prepare("SELECT id FROM credential WHERE integration_id = ? AND id != ?");
    const upsert = target.prepare(`INSERT INTO credential (${quoted}) VALUES (${columns.map(() => "?").join(", ")})
      ON CONFLICT(id) DO UPDATE SET ${columns.filter(column => column !== "id").map(column => `"${column}" = excluded."${column}"`).join(", ")}
      WHERE credential.time_updated < excluded.time_updated`);
    let count = 0;
    target.transaction(() => {
      for (const row of rows) {
        // A project-owned credential overrides the inherited provider login.
        if (byIntegration.get(row.integration_id, row.id)) continue;
        count += upsert.run(...columns.map(column => row[column])).changes;
      }
    })();
    emitNamedEvent({ kind: "worker.credentials_bridged", workerType: "opencode", source: "opencode_v2", count });
  } catch {
    const message = t("runtime.opencode.credentialBridgeFailed");
    emitNamedEvent({ kind: "worker.credentials_bridge_failed", workerType: "opencode", source: "opencode_v2" });
    emitNamedEvent({ kind: "error.surfaced", code: "account.auth.isolation_failed", workerType: "opencode", surface: "toast", message });
    throw new RuntimeHttpError(409, message);
  } finally {
    target?.close();
    source?.close();
  }
}
