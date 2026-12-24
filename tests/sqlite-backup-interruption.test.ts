import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteRecoveryManager } from "../packages/audit-store/src/index.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

async function terminateAfterBackupStage(
  directory: string,
  generationId: string,
  publishDatabase: boolean
): Promise<void> {
  const script = String.raw`
    const { DatabaseSync, backup } = require("node:sqlite");
    const { linkSync, unlinkSync } = require("node:fs");
    const { join } = require("node:path");
    (async () => {
      const directory = process.argv[1];
      const generationId = process.argv[2];
      const publishDatabase = process.argv[3] === "true";
      const source = new DatabaseSync(":memory:");
      source.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('crash-test');");
      const destination = join(directory, generationId + ".sqlite");
      const staging = join(directory, "." + generationId + ".sqlite.backup-00000000-0000-4000-8000-000000000001.tmp");
      await backup(source, staging);
      source.close();
      if (publishDatabase) {
        linkSync(staging, destination);
        unlinkSync(staging);
      }
      process.stdout.write("backup-stage-reached\\n");
      setInterval(() => {}, 1000);
    })().catch(error => {
      process.stderr.write(String(error && error.stack || error));
      process.exitCode = 1;
    });
  `;
  const child = spawn(process.execPath, [
    "-e", script, directory, generationId, String(publishDatabase)
  ], { stdio: ["ignore", "pipe", "pipe"] });

  try {
    await new Promise<void>((resolve, reject) => {
      let output = "";
      const timeout = setTimeout(() => reject(new Error("child did not reach backup staging boundary")), 10_000);
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", chunk => {
        output += chunk;
        if (output.includes("backup-stage-reached")) {
          clearTimeout(timeout);
          resolve();
        }
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", chunk => { output += chunk; });
      child.once("error", error => {
        clearTimeout(timeout);
        reject(error);
      });
      child.once("exit", code => {
        if (!output.includes("backup-stage-reached")) {
          clearTimeout(timeout);
          reject(new Error("child exited before backup staging boundary: " + code + "; " + output));
        }
      });
    });
    child.kill("SIGKILL");
    await once(child, "close");
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await once(child, "close");
    }
  }
}

/** Exercise the real SQLite backup API, then stop at the manifest-staging boundary. */
async function terminateDuringManifestStage(directory: string, generationId: string, publishManifest = false): Promise<void> {
  const script = [
    'const { createHash } = require("node:crypto");',
    'const { DatabaseSync, backup } = require("node:sqlite");',
    'const { linkSync, unlinkSync, writeFileSync, readFileSync } = require("node:fs");',
    'const { join } = require("node:path");',
    '(async () => {',
    '  const directory = process.argv[1];',
    '  const generationId = process.argv[2];',
    '  const publishManifest = process.argv[3] === "true";',
    '  const source = new DatabaseSync(":memory:");',
    '  source.exec("CREATE TABLE sample (value TEXT);");',
    '  source.prepare("INSERT INTO sample VALUES (?)").run("manifest-stage-crash");',
    '  const destination = join(directory, generationId + ".sqlite");',
    '  const databaseStaging = join(directory, "." + generationId + ".sqlite.backup-00000000-0000-4000-8000-000000000003.tmp");',
    '  const pagesCopied = await backup(source, databaseStaging);',
    '  source.close();',
    '  linkSync(databaseStaging, destination);',
    '  unlinkSync(databaseStaging);',
    '  const sha256 = createHash("sha256").update(readFileSync(destination)).digest("hex");',
    '  const manifest = { format: "shakeflake-sqlite-backup", formatVersion: 1, createdAt: new Date().toISOString(), pagesCopied, sha256 };',
    '  const manifestStaging = destination + ".manifest.json.tmp-00000000-0000-4000-8000-000000000004";',
    '  writeFileSync(manifestStaging, JSON.stringify(manifest) + "\\n", { flag: "wx" });',
    '  if (publishManifest) linkSync(manifestStaging, destination + ".manifest.json");',
    '  process.stdout.write("manifest-stage-reached\\n");',
    '  setInterval(() => {}, 1000);',
    '})().catch(error => { process.stderr.write(String(error && error.stack || error)); process.exitCode = 1; });'
  ].join("\n");
  const child = spawn(process.execPath, ["-e", script, directory, generationId, String(publishManifest)], {
    stdio: ["ignore", "pipe", "pipe"]
  });
  try {
    await new Promise<void>((resolve, reject) => {
      let output = "";
      const timeout = setTimeout(() => reject(new Error("child did not reach manifest staging boundary")), 10_000);
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", chunk => {
        output += chunk;
        if (output.includes("manifest-stage-reached")) {
          clearTimeout(timeout);
          resolve();
        }
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", chunk => { output += chunk; });
      child.once("error", error => { clearTimeout(timeout); reject(error); });
      child.once("exit", code => {
        if (!output.includes("manifest-stage-reached")) {
          clearTimeout(timeout);
          reject(new Error("child exited before manifest staging boundary: " + code + "; " + output));
        }
      });
    });
    child.kill("SIGKILL");
    await once(child, "close");
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await once(child, "close");
    }
  }
}

describe("SQLite backup process interruption", () => {
  it("reports a real staging database left by abrupt process termination", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-backup-crash-"));
    directories.push(directory);
    const generationId = "test-20261224T123456789Z-00000000-0000-4000-8000-000000000001";

    await terminateAfterBackupStage(directory, generationId, false);

    const snapshot = await new SqliteRecoveryManager(directory, { prefix: "test" }).inspect();
    expect(snapshot.generations).toEqual([]);
    expect(snapshot.temporaryFiles).toContainEqual(expect.objectContaining({
      generationId,
      kind: "database-staging",
      status: "regular-file",
      publishedEntryRelation: "absent"
    }));
  });

  it("preserves and reports a database published before manifest creation when the process is killed", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-backup-crash-"));
    directories.push(directory);
    const generationId = "test-20261224T123456789Z-00000000-0000-4000-8000-000000000002";

    await terminateAfterBackupStage(directory, generationId, true);

    const snapshot = await new SqliteRecoveryManager(directory, { prefix: "test" }).inspect();
    expect(snapshot.generations).toContainEqual(expect.objectContaining({
      generationId,
      status: "invalid",
      manifest: null,
      error: expect.any(String)
    }));
    expect(snapshot.temporaryFiles).toEqual([]);
  });
  it("reports a manifest staging file left after database publication when the process is killed", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-backup-crash-"));
    directories.push(directory);
    const generationId = "test-20261224T123456789Z-00000000-0000-4000-8000-000000000003";

    await terminateDuringManifestStage(directory, generationId);

    const snapshot = await new SqliteRecoveryManager(directory, { prefix: "test" }).inspect();
    expect(snapshot.generations).toContainEqual(expect.objectContaining({
      generationId, status: "invalid", manifest: null, error: expect.any(String)
    }));
    expect(snapshot.temporaryFiles).toContainEqual(expect.objectContaining({
      generationId, kind: "manifest-staging", status: "regular-file",
      publishedEntryRelation: "absent"
    }));
  });

  it("recognizes a published manifest whose staging hard link remains after process termination", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-backup-crash-"));
    directories.push(directory);
    const generationId = "test-20261224T123456789Z-00000000-0000-4000-8000-000000000004";

    await terminateDuringManifestStage(directory, generationId, true);

    const snapshot = await new SqliteRecoveryManager(directory, { prefix: "test" }).inspect();
    expect(snapshot.generations).toContainEqual(expect.objectContaining({
      generationId,
      status: "verified",
      manifest: expect.objectContaining({ format: "shakeflake-sqlite-backup" }),
      error: null
    }));
    expect(snapshot.temporaryFiles).toContainEqual(expect.objectContaining({
      generationId,
      kind: "manifest-staging",
      status: "regular-file",
      publishedEntryRelation: "same-file"
    }));
  });

});
