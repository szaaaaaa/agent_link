import { randomUUID } from "node:crypto";
import { lstat, readdir, readFile, realpath, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { agyInjection, agyTranscriptSnapshot, agyUserBoundary, parseAgyHook, readAgyTranscript } from "../adapters/agy-adapter.js";
import { agyInbox } from "../agy-hook.js";
import type { AgyStopJob } from "../agy-hook.js";
import { syncId } from "../core/engine.js";
import type { Binding, Engine } from "../core/engine.js";
import { describeGitDrift, readGitState } from "../core/git-state.js";
import { renderInjection } from "../core/sanitizer.js";
import { resolveWorkspace } from "../core/workspace.js";
import { transaction } from "../core/writer.js";
import { agyBackfilledUsers, agyDesktopBackfillEnabled, agyDesktopClosed, agyDesktopFileKey,
  agyDesktopPath, appendAgyDesktop } from "./agy-desktop.js";

interface Session {
  workspace_key: string;
  transcript_path: string;
  file_key: string;
  byte_offset: number;
  full_offset: number;
  invocation_step: number;
  desktop_file_key: string | null;
}

interface Delivery {
  user_step: number;
  marker: string;
  thread_id: string;
  through_turn_id: string | null;
  source_thread_id: string | null;
  target_conversation_id: string | null;
}

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const within = (root: string, path: string) => {
  const sub = relative(root, path);
  return !!sub && sub !== ".." && !sub.startsWith(".." + sep) && !isAbsolute(sub) ? sub : null;
};

async function allowedTranscript(path: string, workspace: string, conversation: string) {
  const canonical = await realpath(path);
  const project = await realpath(workspace);
  if (within(project, canonical)) return canonical;
  for (const product of ["antigravity", "antigravity-cli", "antigravity-ide"]) {
    const base = join(homedir(), ".gemini", product, "brain");
    const root = await realpath(base).catch((error) => { if (!missing(error)) throw error; return null; });
    const inside = root && within(root, canonical);
    if (inside && inside.split(sep)[0] === conversation) return canonical;
  }
  return null;
}

export function agyBridge(db: DatabaseSync, dir: string, warn: (message: string) => void, agentEnabled: () => boolean) {
  const first = process.env.AGENT_LINK_AGY_FIRST_INVOCATION;
  const firstInvocation = first && /^\d+$/.test(first) && Number.isSafeInteger(Number(first)) ? Number(first) : 0;
  const findSession = db.prepare("SELECT * FROM agy_sessions WHERE conversation_id = ?");
  const addSession = db.prepare(`INSERT OR IGNORE INTO agy_sessions (conversation_id, workspace_key, transcript_path, file_key)
    VALUES (?, ?, ?, ?)`);
  const saveCursor = db.prepare("UPDATE agy_sessions SET byte_offset = ?, full_offset = ? WHERE conversation_id = ?");
  const saveInvocation = db.prepare("UPDATE agy_sessions SET invocation_step = ? WHERE conversation_id = ?");
  const findBinding = db.prepare(`SELECT b.*, t.status, t.workspace_key FROM bindings b JOIN threads t ON b.thread_id = t.thread_id
    WHERE agent = 'antigravity' AND native_session_id = ?`);
  const addBinding = db.prepare(`INSERT INTO bindings (thread_id, agent, native_session_id, native_path, native_file_key,
    last_byte_offset, last_seen_turn_id, updated_at) VALUES (?, 'antigravity', ?, ?, ?, ?, ?, ?)`);
  const targetBinding = db.prepare("SELECT native_session_id FROM bindings WHERE thread_id = ? AND agent = 'antigravity'");
  const findDelivery = db.prepare("SELECT * FROM agy_deliveries WHERE conversation_id = ?");
  const saveDelivery = db.prepare(`INSERT OR REPLACE INTO agy_deliveries (conversation_id, user_step, marker, thread_id,
    through_turn_id, source_thread_id, target_conversation_id) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const clearDelivery = db.prepare("DELETE FROM agy_deliveries WHERE conversation_id = ? AND user_step <= ?");
  const targetThread = db.prepare("SELECT status, head_turn_id FROM threads WHERE thread_id = ? AND workspace_key = ?");
  const enabled = db.prepare("SELECT workspace_key, raw_path FROM workspaces WHERE enabled = 1");
  const rememberDesktopFile = db.prepare("UPDATE agy_sessions SET desktop_file_key = ? WHERE conversation_id = ?");
  const desktopBacklog = db.prepare(`SELECT b.native_session_id, b.native_path
    FROM bindings b JOIN threads t ON t.thread_id = b.thread_id JOIN workspaces w ON w.workspace_key = t.workspace_key
    JOIN agy_sessions s ON s.conversation_id = b.native_session_id AND s.transcript_path = b.native_path
    WHERE b.agent = 'antigravity' AND t.status = 'SYNCED' AND w.enabled = 1 AND t.head_turn_id IS NOT NULL
      AND b.last_native_cursor IS NOT NULL AND b.last_timeline_turn_id IS NOT t.head_turn_id
      AND NOT EXISTS (SELECT 1 FROM agy_deliveries d WHERE d.conversation_id = s.conversation_id)
    ORDER BY t.updated_at, b.thread_id`);
  const backfillErrors = new Map<string, { retryAt: number; text: string }>();
  let nextCheck = 0;
  let activeDesktop = false;
  let lastAttempted: string | undefined;
  const git = async (workspace: string) => {
    try { return await readGitState(workspace); }
    catch { warn("[agy] Git baseline unavailable"); return null; }
  };

  function selectWorkspace(candidates: string[]) {
    const paths = new Map<string, string>();
    for (const row of enabled.iterate()) {
      if (typeof row.workspace_key === "string" && typeof row.raw_path === "string" &&
          resolveWorkspace([row.raw_path], new Set([row.workspace_key]))) paths.set(row.workspace_key, row.raw_path);
    }
    const key = resolveWorkspace(candidates, new Set(paths.keys()));
    return key ? { key, raw: paths.get(key)! } : null;
  }

  async function context(conversation: string, path: string, workspace: { key: string; raw: string }) {
    // Validate the supplied name before resolving it, and validate the resolved path before reading its contents.
    const info = await agyTranscriptSnapshot(path);
    const canonical = await allowedTranscript(path, workspace.raw, conversation);
    if (!canonical) return null;
    const session = findSession.get(conversation) as unknown as Session | undefined;
    const row = findBinding.get(conversation);
    if (session && (session.workspace_key !== workspace.key || session.transcript_path !== canonical ||
        session.file_key !== info.key || session.byte_offset > info.bytes)) return null;
    if (row && (!session || row.workspace_key !== workspace.key || row.native_path !== canonical)) return null;
    return { canonical, info, session, row };
  }

  async function ingest(engine: Engine, job: AgyStopJob): Promise<boolean> {
    const workspace = selectWorkspace([job.workspace]);
    if (!workspace || workspace.key !== job.workspace) return true;
    const ctx = await context(job.conversationId, job.path, workspace);
    if (!ctx || ctx.info.key !== job.snapshot.key || job.snapshot.bytes > ctx.info.bytes) return true;
    let byteOffset = ctx.session?.byte_offset ?? 0;
    if (byteOffset >= job.snapshot.bytes) return true;
    let binding = ctx.row as unknown as Binding | undefined;
    const desktopPath = ctx.session?.desktop_file_key && agyDesktopPath(job.conversationId, ctx.canonical);
    const imported = desktopPath
      ? agyBackfilledUsers(desktopPath, ctx.session!.desktop_file_key!, Number(binding?.last_native_cursor ?? -1))
      : undefined;
    let state: Awaited<ReturnType<typeof git>> | undefined;
    for await (const turn of readAgyTranscript(ctx.canonical,
      { byteOffset, fullByteOffset: ctx.session?.full_offset ?? 0 }, job.snapshot, imported)) {
      if (state === undefined) state = await git(workspace.raw);
      const delivery = findDelivery.get(job.conversationId) as unknown as Delivery | undefined;
      const accepted = delivery && delivery.user_step === Number(turn.anchor) && delivery.marker === turn.deliveryMarker;
      const target = accepted ? targetThread.get(delivery.thread_id, workspace.key) : undefined;
      const switching = binding?.thread_id !== delivery?.thread_id;
      if (accepted && target && delivery.source_thread_id === (ctx.row?.thread_id ?? null) &&
          (!switching || (target.status === "SYNCED" && target.head_turn_id === delivery.through_turn_id &&
            (!ctx.row || ctx.row.status === "SYNCED") &&
            delivery.target_conversation_id === (targetBinding.get(delivery.thread_id)?.native_session_id ?? null)))) {
        // With a durable receipt, leave the cursor unchanged so a crash still retries the native turn.
        transaction(db, () => {
          if (switching) {
            db.prepare(`DELETE FROM bindings WHERE agent = 'antigravity' AND (native_session_id = ? OR thread_id = ?)`)
              .run(job.conversationId, delivery.thread_id);
            addBinding.run(delivery.thread_id, job.conversationId, ctx.canonical, ctx.info.key, byteOffset,
              delivery.through_turn_id, Date.now());
          } else {
            db.prepare(`UPDATE bindings SET last_seen_turn_id = ? WHERE agent = 'antigravity' AND native_session_id = ?`)
              .run(delivery.through_turn_id, job.conversationId);
          }
          clearDelivery.run(job.conversationId, delivery.user_step);
        });
        binding = findBinding.get(job.conversationId) as unknown as Binding;
      }
      if (!binding) {
        const now = Date.now();
        const id = syncId("th", now);
        transaction(db, () => {
          addSession.run(job.conversationId, workspace.key, ctx.canonical, ctx.info.key);
          db.prepare(`INSERT INTO threads (thread_id, workspace_key, title, created_at, updated_at) VALUES (?, ?, '', ?, ?)`)
            .run(id, workspace.key, now, now);
          addBinding.run(id, job.conversationId, ctx.canonical, ctx.info.key, byteOffset, null, now);
        });
        binding = findBinding.get(job.conversationId) as unknown as Binding;
      }
      await engine.record(binding, workspace.key, { ...turn, parentTurnId: binding.last_seen_turn_id }, turn.cursor.byteOffset,
        { nativeCursor: String(turn.lastStep), git: state ?? undefined, commit: () => {
          saveCursor.run(turn.cursor.byteOffset, turn.cursor.fullByteOffset, job.conversationId);
          clearDelivery.run(job.conversationId, Number(turn.anchor));
        } });
      byteOffset = turn.cursor.byteOffset;
    }
    return byteOffset >= job.snapshot.bytes;
  }

  async function drain(engine: Engine): Promise<void> {
    if (!agentEnabled()) return;
    const inbox = agyInbox(dir);
    const names = await readdir(inbox).catch((error) => { if (missing(error)) return []; throw error; });
    for (const name of names.sort()) {
      if (!agentEnabled()) return;
      if (!/^\d+-[0-9a-f-]+\.json$/.test(name)) continue;
      const path = join(inbox, name);
      try {
        const info = await lstat(path);
        if (!info.isFile() || info.size > 32_768) continue;
        const job: AgyStopJob = JSON.parse(await readFile(path, "utf8"));
        if (!job || typeof job.conversationId !== "string" || !job.conversationId || job.conversationId.length > 256 ||
            typeof job.path !== "string" || typeof job.workspace !== "string" || typeof job.snapshot?.key !== "string" ||
            !Number.isSafeInteger(job.snapshot?.bytes) || job.snapshot.bytes < 0) throw new Error("Invalid queued Antigravity Stop");
        if (await ingest(engine, job)) await unlink(path);
      } catch (error) { if (!missing(error)) warn(`[agy] Stop job ${name} was not processed`); }
    }
  }

  function backfillStatus(id: string) {
    const row = findBinding.get(id);
    if (typeof row?.native_path !== "string" || !agyDesktopPath(id, row.native_path)) {
      return { native_timeline: "unsupported" };
    }
    const error = backfillErrors.get(id)?.text;
    return { native_timeline: "desktop", backfill_state: !agyDesktopBackfillEnabled ? "disabled"
      : error ? "error" : activeDesktop ? "waiting_for_unlock" : "pending", backfill_error: error };
  }

  async function backfill(engine: Engine, cancelled: () => boolean): Promise<void> {
    if (!agyDesktopBackfillEnabled || cancelled() || Date.now() < nextCheck) return;
    const pending = desktopBacklog.all().flatMap((row) => {
      const id = String(row.native_session_id);
      const path = agyDesktopPath(id, String(row.native_path));
      return path ? [{ id, path }] : [];
    });
    for (const id of backfillErrors.keys()) if (!pending.some((row) => row.id === id)) backfillErrors.delete(id);
    const eligible = pending.filter(({ id }) => (backfillErrors.get(id)?.retryAt ?? 0) <= Date.now());
    if (!eligible.length) return;
    const candidate = eligible[(eligible.findIndex(({ id }) => id === lastAttempted) + 1) % eligible.length];
    nextCheck = Date.now() + 2500;
    activeDesktop = !await agyDesktopClosed();
    if (activeDesktop || cancelled()) return;
    const { id, path } = candidate;
    lastAttempted = id;
    try {
      await engine.serial(async () => {
        const row = findBinding.get(id);
        if (!row || row.status !== "SYNCED" || typeof row.native_path !== "string" || cancelled() ||
            agyDesktopPath(id, row.native_path) !== path || findDelivery.get(id)) return;
        const session = findSession.get(id) as unknown as Session | undefined;
        const thread = targetThread.get(row.thread_id!, row.workspace_key!);
        if (!session || !selectWorkspace([String(row.workspace_key)]) || typeof thread?.head_turn_id !== "string") return;
        const binding = row as unknown as Binding;
        const lastNative = Number(binding.last_native_cursor);
        if (binding.last_native_cursor === null || !Number.isSafeInteger(lastNative) || lastNative < 0) return;
        const pending = engine.missingNative(binding);
        const unseen = engine.deliveryUnread(binding.thread_id, binding.last_seen_turn_id);
        if (!pending || !unseen) throw new Error("Antigravity desktop cursor is not on the current branch");
        const turns = [];
        for (const turnId of pending.slice(0, 16)) turns.push(await engine.readTurn(binding.thread_id, turnId));
        const transcript = await agyTranscriptSnapshot(row.native_path);
        if (transcript.key !== session.file_key || transcript.bytes < session.byte_offset) {
          throw new Error("Antigravity transcript was replaced or truncated");
        }
        if (transcript.bytes !== session.byte_offset || cancelled()) return;
        if (turns.length) {
          const fileKey = agyDesktopFileKey(path);
          if (session.desktop_file_key && session.desktop_file_key !== fileKey) throw new Error("Antigravity desktop database was replaced");
          // Persist the file identity before writing so Stop can recognize backfilled steps after a daemon crash.
          rememberDesktopFile.run(fileKey, id);
          await appendAgyDesktop(dir, path, fileKey, id, lastNative, turns, cancelled);
        }
        const through = pending.length > turns.length ? turns.at(-1)!.turn_id : thread.head_turn_id;
        db.prepare(`UPDATE bindings SET last_timeline_turn_id = ?, last_seen_turn_id = ?
          WHERE agent = 'antigravity' AND native_session_id = ?`)
          .run(through, unseen.includes(through) ? through : binding.last_seen_turn_id, id);
      });
      backfillErrors.delete(id);
    } catch (error) {
      if (cancelled()) return;
      const text = error instanceof Error ? error.message : String(error);
      backfillErrors.set(id, { retryAt: Date.now() + 10_000, text });
      warn(`[antigravity sync] ${id}: ${text}`);
    }
  }

  async function dispatch(engine: Engine, event: "SessionStart" | "PreInvocation", arg: string) {
    if (event === "SessionStart" || !agentEnabled()) return {};
    const { input, deadline } = JSON.parse(arg);
    if (!Number.isSafeInteger(deadline) || deadline <= Date.now() || deadline > Date.now() + 3000) return {};
    const hook = parseAgyHook(event, input);
    if (!hook || hook.invocationNum !== firstInvocation ||
        !hook.transcriptPath || hook.lastUserInput === undefined) return {};
    const workspace = selectWorkspace(hook.candidates);
    if (!workspace) return {};

    const selector = /(?<!\S)#link[ \t]+([a-z0-9_-]+)(?=$|[\s.,!?;，。！？；])/i.exec(hook.lastUserInput)?.[1];
    if (!selector && !findBinding.get(hook.conversationId)) return {};
    // Older Stop jobs must be accounted for before a new window step can change the binding.
    await drain(engine);
    if (deadline <= Date.now()) return {};
    const ctx = await context(hook.conversationId, hook.transcriptPath, workspace);
    if (!ctx) return {};
    const boundary = await agyUserBoundary(ctx.canonical, hook.lastUserInput, ctx.session?.byte_offset ?? 0, ctx.info.key);
    if (!boundary || boundary.step <= (ctx.session?.invocation_step ?? -1)) return {};
    const rows = selector ? db.prepare(`SELECT thread_id, head_turn_id, status FROM threads WHERE workspace_key = ?
      AND head_turn_id IS NOT NULL ORDER BY updated_at DESC, thread_id DESC`).all(workspace.key) : [];
    const key = selector?.toLowerCase();
    const matches = key && key !== "latest" ? rows.filter(({ thread_id }) => {
      const id = String(thread_id).toLowerCase();
      return id.startsWith(key) || id.slice(-8) === key;
    }) : [];
    const target = selector ? key === "latest" ? rows[0] : rows.find((t) => String(t.thread_id).toLowerCase() === key) ??
      (matches.length === 1 ? matches[0] : undefined) : ctx.row;
    if (!target || target.status !== "SYNCED") return {};
    const id = String(target.thread_id);
    if (ctx.row && ctx.row.thread_id !== id && ctx.row.status !== "SYNCED") return {};
    const seen = selector ? null : (ctx.row?.last_seen_turn_id ?? null) as string | null;
    const unread = engine.deliveryUnread(id, seen);
    if (!unread) return {};
    const state = await git(workspace.raw);
    const previous = typeof ctx.row?.last_git_fp === "string"
      ? { head: ctx.row.last_git_head as string | null, fingerprint: ctx.row.last_git_fp } : null;
    const drift = await describeGitDrift(workspace.raw, previous, state).catch(() => "");
    const delivery = await engine.deliveryContext(id, unread, drift);
    const marker = randomUUID().replaceAll("-", "");
    const content = renderInjection(id, delivery.turns, delivery.state, "", `<!-- agent-link-agy:${marker} -->\n`);
    if (!content) return {};
    const snapshot = await agyTranscriptSnapshot(ctx.canonical);
    if (snapshot.key !== ctx.info.key || snapshot.bytes !== boundary.size || deadline <= Date.now() || !agentEnabled()) return {};
    transaction(db, () => {
      addSession.run(hook.conversationId, workspace.key, ctx.canonical, ctx.info.key);
      saveInvocation.run(boundary.step, hook.conversationId);
      saveDelivery.run(hook.conversationId, boundary.step, marker, id, unread.at(-1) ?? seen, ctx.row?.thread_id ?? null,
        targetBinding.get(id)?.native_session_id ?? null);
    });
    return agyInjection(content);
  }
  return { dispatch, drain, backfill, backfillStatus };
}
