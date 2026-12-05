import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import type { Turn } from "../adapters/types.js";
import { saveNativeBackup } from "../core/writer.js";

const gemini = join(homedir(), ".gemini");
const desktop = join(gemini, "antigravity");
export const agyDesktopBackfillEnabled = process.platform === "win32" && process.env.AGENT_LINK_AGY_AUTO_SYNC === "1";

export function agyDesktopPath(id: string, transcript: string) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ||
      relative(join(desktop, "brain", id, ".system_generated", "logs", "transcript.jsonl"), transcript)) return null;
  return join(desktop, "conversations", id + ".db");
}

export function agyDesktopFileKey(path: string): string {
  const info = lstatSync(path);
  if (!info.isFile() || relative(path, realpathSync(path))) throw new Error("Unsafe Antigravity desktop database path");
  return `${info.dev}:${info.ino}`;
}

const processCheck = String.raw`
$ErrorActionPreference = 'Stop'
$target = [IO.Path]::GetFullPath($env:AGENT_LINK_CHECK_GEMINI)
$homeDir = [IO.Path]::GetDirectoryName($target)
$normal = [IO.Path]::Combine([Environment]::GetFolderPath('UserProfile'), '.gemini')
$filter = "Name = 'Antigravity.exe' OR Name = 'language_server.exe' OR Name = 'agy.exe'"
foreach ($proc in Get-CimInstance -ClassName Win32_Process -Filter $filter) {
  if ($proc.Name -eq 'language_server.exe' -and $proc.ExecutablePath -and $proc.ExecutablePath -notmatch 'antigravity') { continue }
  if (!$proc.CommandLine -or $target -ieq $normal) { 'busy'; exit }
  if ($proc.CommandLine -match '(?:^|\s)--?gemini_dir(?:=|\s+)(?:"([^"]+)"|([^\s"]+))') {
    $dir = if ($Matches[1]) { $Matches[1] } else { $Matches[2] }
    if (![IO.Path]::IsPathRooted($dir) -or [IO.Path]::GetFullPath($dir) -ieq $target) { 'busy'; exit }
  } elseif ($proc.CommandLine -match '(?:^|\s)"?--user-data-dir(?:=|\s+)(?:"([^"]+)"|([^\s"]+))') {
    $dir = if ($Matches[1]) { $Matches[1] } else { $Matches[2] }
    if (![IO.Path]::IsPathRooted($dir) -or $dir -ieq $homeDir -or
        $dir.StartsWith($homeDir + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { 'busy'; exit }
  }
}
'closed'
`;

export async function agyDesktopClosed() {
  const powershell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const result = await promisify(execFile)(powershell,
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(processCheck, "utf16le").toString("base64")],
    { env: { ...process.env, AGENT_LINK_CHECK_GEMINI: gemini }, windowsHide: true, timeout: 4000 });
  return result.stdout.trim() === "closed";
}

function varint(value: number): Buffer {
  const bytes = [];
  while (value >= 128) {
    bytes.push(value % 128 + 128);
    value = Math.floor(value / 128);
  }
  return Buffer.from([...bytes, value]);
}

const integer = (field: number, value: number) => Buffer.concat([varint(field * 8), varint(value)]);
const message = (field: number, data: Buffer) => Buffer.concat([varint(field * 8 + 2), varint(data.length), data]);
const string = (field: number, value: string) => message(field, Buffer.from(value));

// Use a reserved prefix in the native 32-hex model content ID, invisible in the chat text.
const contentPrefix = createHash("sha256").update("agent-link:antigravity").digest("hex").slice(0, 12);
const marker = string(35, contentPrefix + "0".repeat(20)).subarray(0, 15);
const contentId = (turnId: string, role: string) =>
  contentPrefix + createHash("sha256").update(`${turnId}:${role}`).digest("hex").slice(0, 20);

export function agyBackfilledUsers(path: string, fileKey: string, after: number): Set<number> {
  if (agyDesktopFileKey(path) !== fileKey) throw new Error("Antigravity desktop database was replaced");
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return new Set(db.prepare("SELECT idx FROM steps WHERE idx > ? AND step_type = 14 AND instr(metadata, ?) > 0")
      .all(after, marker).map((row) => Number(row.idx)));
  } finally { db.close(); }
}

export async function appendAgyDesktop(dataDir: string, path: string, fileKey: string, id: string, lastNative: number,
  turns: Turn[], cancelled: () => boolean = () => false) {
  if (agyDesktopFileKey(path) !== fileKey) throw new Error("Antigravity desktop database was replaced");
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE; BEGIN IMMEDIATE");
    try {
      if (agyDesktopFileKey(path) !== fileKey || db.prepare("PRAGMA user_version").get()?.user_version !== 1) {
        throw new Error("Unsupported or replaced Antigravity desktop database");
      }
      const identities = db.prepare("SELECT trajectory_id, cascade_id, trajectory_type FROM trajectory_meta").all();
      const identity = identities[0];
      if (identities.length !== 1 || identity?.cascade_id !== id || identity.trajectory_type !== 4 ||
          typeof identity.trajectory_id !== "string" || !identity.trajectory_id) throw new Error("Antigravity desktop conversation ID mismatch");
      const trajectory = identity.trajectory_id;
      const tail = db.prepare("SELECT max(idx) AS idx FROM steps").get()?.idx;
      if (typeof tail !== "number" || tail < lastNative ||
          db.prepare(`SELECT 1 FROM steps WHERE step_format <> 0 OR
            (idx > ? AND (metadata IS NULL OR instr(metadata, ?) = 0)) LIMIT 1`).get(lastNative, marker)) {
        throw new Error("Antigravity has unread native steps or an unsupported step format");
      }
      let index = tail + 1;
      const exists = db.prepare("SELECT idx FROM steps WHERE step_type = ? AND instr(metadata, ?) > 0");
      const records: [number, number, Buffer, Buffer][] = [];
      for (const turn of turns) {
        const userId = contentId(turn.turn_id, "user");
        const answerId = contentId(turn.turn_id, "assistant");
        const user = exists.get(14, string(35, userId));
        const answer = exists.get(15, string(35, answerId));
        if (user || answer) {
          if (!user || answer?.idx !== Number(user.idx) + 1) throw new Error("Incomplete Antigravity backfill pair");
          continue;
        }
        const executionId = randomUUID();
        const now = Date.now();
        const timestamp = Buffer.concat([integer(1, Math.floor(now / 1000)), integer(2, (now % 1000) * 1_000_000)]);
        const write = (type: number, source: number, content: string, body: Buffer) => {
          const from = Buffer.concat([string(1, trajectory), integer(2, index), string(4, id)]);
          const metadata = Buffer.concat([message(1, timestamp), integer(3, source), string(12, executionId),
            message(20, from), string(35, content)]);
          const payload = Buffer.concat([integer(1, type), integer(4, 3), message(5, metadata), body]);
          records.push([index++, type, metadata, payload]);
        };
        write(14, 4, userId, message(19, Buffer.concat([string(2, turn.user_text), message(3, string(1, turn.user_text))])));
        write(15, 2, answerId, message(20, Buffer.concat([string(1, turn.assistant_text), string(6, answerId), string(8, turn.assistant_text)])));
      }
      if (records.length) {
        const anchor = db.prepare(`SELECT length(step_payload) AS bytes, substr(step_payload, -65536) AS tail
          FROM steps WHERE idx = ?`).get(tail);
        if (!(anchor?.tail instanceof Uint8Array)) throw new Error("Cannot back up Antigravity's original tail step");
        await saveNativeBackup(dataDir, { path, fileKey, format: "antigravity-desktop", conversationId: id,
          stepIndex: tail, bytes: anchor.bytes, firstAppended: tail + 1, lastAppended: index - 1 }, Buffer.from(anchor.tail));
        if (cancelled()) throw new Error("Antigravity backfill cancelled before writing");
        const add = db.prepare("INSERT INTO steps(idx, step_type, status, metadata, step_payload) VALUES (?, ?, 3, ?, ?)");
        for (const record of records) add.run(...record);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally { db.close(); }
}
