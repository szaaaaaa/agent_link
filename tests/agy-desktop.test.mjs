import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { readAgyTranscript } from "../dist/adapters/agy-adapter.js";
import { agyBackfilledUsers, agyDesktopFileKey, appendAgyDesktop } from "../dist/daemon/agy-desktop.js";

test("Antigravity desktop append is transactional, retryable, and its imported turns do not echo", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "agent-link-agy-db-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const id = "0c455830-48a9-4e64-aa34-dc2158fa8a1b";
  const path = join(directory, id + ".db");
  const native = new DatabaseSync(path);
  try {
    native.exec(`PRAGMA user_version = 1;
      CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT, trajectory_type INTEGER);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB,
        step_payload BLOB, step_format INTEGER NOT NULL DEFAULT 0);
      INSERT INTO steps VALUES (0,14,3,NULL,X'0102',0), (1,15,3,NULL,X'0304',0);`);
    native.prepare("INSERT INTO trajectory_meta VALUES ('trajectory', ?, 4)").run(id);
  } finally { native.close(); }
  const key = agyDesktopFileKey(path);
  const turns = [{ turn_id: "tu_pi", user_text: "Pi question", assistant_text: "Pi answer\nsecond line" },
    { turn_id: "tu_codex", user_text: "Codex question", assistant_text: "Codex answer" }];
  await appendAgyDesktop(directory, path, key, id, 1, turns);
  await appendAgyDesktop(directory, path, key, id, 1, turns);
  assert.equal((await readdir(join(directory, "backups"))).length, 1);
  assert.deepEqual([...agyBackfilledUsers(path, key, 1)], [2, 4]);

  const read = new DatabaseSync(path);
  try {
    const steps = read.prepare("SELECT step_type, step_payload FROM steps ORDER BY idx").all();
    assert.deepEqual(steps.map((step) => step.step_type), [14, 15, 14, 15, 14, 15]);
    assert.deepEqual(steps.slice(0, 2).map((step) => Buffer.from(step.step_payload).toString("hex")), ["0102", "0304"]);
    assert.ok(Buffer.from(steps[3].step_payload).includes("Pi answer\nsecond line"));
    read.exec("INSERT INTO steps VALUES (6,14,3,NULL,X'0506',0)");
  } finally { read.close(); }
  await assert.rejects(appendAgyDesktop(directory, path, key, id, 1, turns), /unread native steps/);
  await assert.rejects(appendAgyDesktop(directory, path, key, "other-conversation", 1, turns), /ID mismatch/);

  const transcript = join(directory, "transcript.jsonl");
  await writeFile(transcript, [...turns.map((turn) => [turn.user_text, turn.assistant_text]), ["Local question", "Local answer"]]
    .flatMap(([user, answer], index) => [{ step_index: 2 + index * 2, type: "USER_INPUT", status: "DONE", content: user },
      { step_index: 3 + index * 2, type: "PLANNER_RESPONSE", status: "DONE", content: answer }])
    .map((step) => JSON.stringify(step) + "\n").join(""));
  const emitted = [];
  for await (const turn of readAgyTranscript(transcript, undefined, undefined, agyBackfilledUsers(path, key, 1))) emitted.push(turn);
  assert.deepEqual(emitted.map((turn) => [turn.userText, turn.assistantText]), [["Local question", "Local answer"]]);
});
