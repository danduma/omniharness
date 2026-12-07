import { afterEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { bridgeOpenCodeCredentials } from "@/server/agent-runtime/opencode-credentials";

const roots: string[] = [];
const schema = `CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, label TEXT NOT NULL, value TEXT NOT NULL, connector_id TEXT, method_id TEXT, active INTEGER, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL)`;
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "omni-opencode-auth-")); roots.push(root);
  const source = join(root, "global.db"), target = join(root, "project.db");
  const database = new Database(source);
  database.exec(schema);
  database.exec("CREATE TABLE session (id TEXT PRIMARY KEY)");
  database.exec("INSERT INTO session VALUES ('private-global-session')");
  database.prepare("INSERT INTO credential VALUES (?, ?, ?, ?, NULL, NULL, 1, 1, 2)").run("refuseless-id", "refuseless", "Refuseless", '{"type":"api","key":"fixture-key"}');
  database.close();
  return {source, target};
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, {recursive:true,force:true}); });

describe("OpenCode v2 provider credential bridge", () => {
  it("makes global provider credentials available without copying conversations", () => {
    const {source,target}=fixture();
    bridgeOpenCodeCredentials(source,target);
    const database=new Database(target);
    expect(database.prepare("SELECT integration_id,value FROM credential").all()).toEqual([{integration_id:"refuseless",value:'{"type":"api","key":"fixture-key"}'}]);
    expect(database.prepare("SELECT name FROM sqlite_master WHERE name='session'").get()).toBeUndefined();
    database.close();
  });
  it("updates a bridged key while preserving project-specific provider credentials", () => {
    const {source,target}=fixture();
    bridgeOpenCodeCredentials(source,target);
    const global=new Database(source);
    global.prepare("UPDATE credential SET value=?,time_updated=3 WHERE id='refuseless-id'").run('updated-key');
    global.prepare("INSERT INTO credential VALUES ('global-other','other','Other','global-value',NULL,NULL,1,1,3)").run();
    global.close();
    const project=new Database(target);
    project.prepare("INSERT INTO credential VALUES ('project-other','other','Other','project-value',NULL,NULL,1,1,4)").run();
    project.close();
    bridgeOpenCodeCredentials(source,target);
    const check=new Database(target);
    expect(check.prepare("SELECT value FROM credential WHERE id='refuseless-id'").get()).toEqual({value:'updated-key'});
    expect(check.prepare("SELECT value FROM credential WHERE integration_id='other'").all()).toEqual([{value:'project-value'}]);
    check.close();
  });
  it("leaves legacy installations and identical storage paths alone", () => {
    const {source,target}=fixture();
    bridgeOpenCodeCredentials(source,source);
    bridgeOpenCodeCredentials(source+'-missing',target);
    expect(existsSync(target)).toBe(false);
  });
});
