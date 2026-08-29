import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupTempDirs, makeTempDir } from "../../test/helpers/temp-dir.js";
import { readSessionArchiveContentSync } from "../config/sessions/archive-compression.js";
import {
  closeOpenClawAgentDatabasesForTest,
  listOpenClawRegisteredAgentDatabases,
  openOpenClawAgentDatabase,
} from "../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import { requireNodeSqlite } from "./node-sqlite.js";
import { migrateLegacyMediaPersistence } from "./state-migrations.media-persistence.js";
import {
  createEvent,
  createLegacyDatabaseFixture,
  PREVIOUS_VERSION,
  readDatabaseSnapshot,
  writeArchive,
} from "./state-migrations.media-persistence.test-support.js";

const tempDirs: string[] = [];

afterEach(() => {
  closeOpenClawAgentDatabasesForTest();
  closeOpenClawStateDatabaseForTest();
  cleanupTempDirs(tempDirs);
});

describe("legacy media persistence doctor migration failure modes", () => {
  it("aborts one database on invalid JSON without advancing its version", async () => {
    const stateDir = makeTempDir(tempDirs, "media-persistence-corrupt-");
    const env = { OPENCLAW_STATE_DIR: stateDir };
    const databasePath = createLegacyDatabaseFixture({
      env,
      eventsBySession: {
        corrupt: [
          createEvent({
            id: "event-1",
            parentId: null,
            timestamp: 1000,
            message: { role: "user", MediaPath: "/media/a.png" },
          }),
        ],
      },
    });
    const { DatabaseSync } = requireNodeSqlite();
    const database = new DatabaseSync(databasePath);
    database
      .prepare("UPDATE transcript_events SET event_json = ? WHERE session_id = ? AND seq = 0")
      .run("{broken", "corrupt");
    database.close();

    expect(() => openOpenClawAgentDatabase({ agentId: "main", env })).toThrow(
      "run openclaw doctor --fix to migrate persisted media",
    );
    closeOpenClawAgentDatabasesForTest();
    const result = await migrateLegacyMediaPersistence({ env });
    expect(result.warnings).toHaveLength(1);
    expect(result.changes).toEqual([]);
    expect(result.warnings[0]).toContain(`Skipped agent database migration for ${databasePath}:`);
    expect(result.warnings[0]).toContain("invalid transcript JSON");
    expect(readDatabaseSnapshot(databasePath).version.user_version).toBe(PREVIOUS_VERSION);
    expect(listOpenClawRegisteredAgentDatabases({ env })).toEqual([]);
    expect(
      listOpenClawRegisteredAgentDatabases({
        env,
        includeIncompatibleSchemaVersions: true,
      }),
    ).toEqual([expect.objectContaining({ path: databasePath, schemaVersion: PREVIOUS_VERSION })]);
  });

  it("aborts one database on invalid trajectory JSON without advancing its version", async () => {
    const stateDir = makeTempDir(tempDirs, "media-persistence-corrupt-trajectory-");
    const env = { OPENCLAW_STATE_DIR: stateDir };
    const databasePath = createLegacyDatabaseFixture({
      env,
      eventsBySession: {
        corrupt: [
          createEvent({
            id: "event-1",
            parentId: null,
            timestamp: 1000,
            message: { role: "user", MediaPath: "/media/a.png" },
          }),
        ],
      },
    });
    const { DatabaseSync } = requireNodeSqlite();
    const database = new DatabaseSync(databasePath);
    database
      .prepare(
        "INSERT INTO trajectory_runtime_events(session_id,seq,run_id,event_json,created_at) VALUES(?,?,?,?,?)",
      )
      .run("corrupt", 0, "run-1", "{broken", 2000);
    database.close();

    const result = await migrateLegacyMediaPersistence({ env });
    expect(result.warnings).toHaveLength(1);
    expect(result.changes).toEqual([]);
    expect(result.warnings[0]).toContain(`Skipped agent database migration for ${databasePath}:`);
    expect(result.warnings[0]).toContain("invalid trajectory JSON");
    const snapshot = readDatabaseSnapshot(databasePath);
    expect(snapshot.version.user_version).toBe(PREVIOUS_VERSION);
    expect(snapshot.trajectoryCount).toBe(1);
  });

  it("aborts on active-row drift and archive source replacement without partial deletion", async () => {
    const stateDir = makeTempDir(tempDirs, "media-persistence-drift-");
    const env = { OPENCLAW_STATE_DIR: stateDir };
    const { DatabaseSync } = requireNodeSqlite();
    const event = createEvent({
      id: "event-1",
      parentId: null,
      timestamp: 1000,
      message: { role: "user", content: "before", MediaPath: "/media/a.png" },
    });
    const databasePath = createLegacyDatabaseFixture({
      env,
      eventsBySession: { drift: [event] },
    });
    const transcriptDrift = await migrateLegacyMediaPersistence({
      env,
      hooks: {
        beforeDatabaseTransaction: (pathname) => {
          if (pathname !== databasePath) {
            return;
          }
          const writer = new DatabaseSync(databasePath);
          writer
            .prepare(
              "UPDATE transcript_events SET created_at = created_at + 1 WHERE session_id = ?",
            )
            .run("drift");
          writer.close();
        },
      },
    });
    expect(transcriptDrift.warnings.join("\n")).toContain("source changed");
    expect(readDatabaseSnapshot(databasePath).version.user_version).toBe(PREVIOUS_VERSION);

    const trajectoryWriter = new DatabaseSync(databasePath);
    trajectoryWriter
      .prepare(
        "INSERT INTO trajectory_runtime_events(session_id,seq,run_id,event_json,created_at) VALUES(?,?,?,?,?)",
      )
      .run(
        "drift",
        0,
        "run-1",
        JSON.stringify({ data: { messagesSnapshot: [{ role: "user", MediaPath: "/old.png" }] } }),
        2000,
      );
    trajectoryWriter.close();
    const trajectoryDrift = await migrateLegacyMediaPersistence({
      env,
      hooks: {
        beforeDatabaseTransaction: (pathname) => {
          if (pathname !== databasePath) {
            return;
          }
          const writer = new DatabaseSync(databasePath);
          writer
            .prepare(
              "UPDATE trajectory_runtime_events SET event_json = ? WHERE session_id = ? AND seq = 0",
            )
            .run(
              JSON.stringify({
                data: { messagesSnapshot: [{ role: "user", MediaPath: "/changed.png" }] },
              }),
              "drift",
            );
          writer.close();
        },
      },
    });
    expect(trajectoryDrift.warnings.join("\n")).toContain("trajectory source changed");
    expect(readDatabaseSnapshot(databasePath).version.user_version).toBe(PREVIOUS_VERSION);

    const archivePath = path.join(
      stateDir,
      "agents",
      "main",
      "sessions",
      "drift.jsonl.deleted.2026-07-24T01-02-03.000Z",
    );
    writeArchive(archivePath, [event], false);
    const archiveDrift = await migrateLegacyMediaPersistence({
      env,
      hooks: {
        beforeArchiveReplace: (candidate) => {
          if (candidate === archivePath) {
            fs.writeFileSync(archivePath, "replacement\n");
          }
        },
      },
    });
    expect(archiveDrift.warnings.join("\n")).toContain("changed before atomic");
    expect(fs.readFileSync(archivePath, "utf8")).toBe("replacement\n");
  });

  it("rejects ambiguous sparse arrays and ignores stale interrupted temp files", async () => {
    const stateDir = makeTempDir(tempDirs, "media-persistence-sparse-");
    const env = { OPENCLAW_STATE_DIR: stateDir };
    createLegacyDatabaseFixture({ env, eventsBySession: {} });
    const archiveDir = path.join(stateDir, "agents", "main", "sessions");
    const archivePath = path.join(archiveDir, "sparse.jsonl.bak.2026-07-24T01-02-03.000Z");
    const event = createEvent({
      id: "event-1",
      parentId: null,
      timestamp: 1000,
      message: {
        role: "user",
        MediaPaths: ["", "/media/b.png"],
        MediaTypes: ["image/png"],
      },
    });
    writeArchive(archivePath, [event], false);
    expect((await migrateLegacyMediaPersistence({ env })).warnings.join("\n")).toContain(
      "ambiguous sparse positional alignment",
    );
    fs.unlinkSync(archivePath);

    const corruptArchivePath = path.join(
      archiveDir,
      "corrupt.jsonl.deleted.2026-07-24T01-02-04.000Z",
    );
    fs.writeFileSync(corruptArchivePath, "{broken\n");
    expect((await migrateLegacyMediaPersistence({ env })).warnings.join("\n")).toContain(
      "invalid transcript JSON",
    );
    expect(fs.readFileSync(corruptArchivePath, "utf8")).toBe("{broken\n");
    fs.unlinkSync(corruptArchivePath);

    writeArchive(
      archivePath,
      [
        createEvent({
          id: "event-1",
          parentId: null,
          timestamp: 1000,
          message: { role: "user", MediaPath: "/media/a.png", MediaType: "image/png" },
        }),
      ],
      false,
    );
    fs.writeFileSync(`${archivePath}.media-retirement.999.interrupted.tmp`, "partial");
    expect((await migrateLegacyMediaPersistence({ env })).changes.join("\n")).toContain(
      "Migrated archived transcript media",
    );
    expect(readSessionArchiveContentSync(archivePath)).toContain('"__openclaw"');
  });
});
