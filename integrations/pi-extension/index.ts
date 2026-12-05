import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeWorkspace } from "../../dist/core/workspace.js";
import { DaemonUnavailable, dataDir, ensureDaemon, request } from "../../dist/daemon/lifecycle.js";

type History = { count: number; turnId?: string; content?: string; warning?: string; busy?: boolean };

export default function agentLink(pi: ExtensionAPI, dir = dataDir()) {
  const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let starting = false;
  let sessionEpoch = 0;

  async function ask(command: "pi-pull" | "pi-preview" | "daemon-status", ctx: ExtensionContext,
    epoch = sessionEpoch): Promise<History | null> {
    if (sessionEpoch !== epoch) return null;
    try {
      const cwd = ctx.cwd;
      const key = normalizeWorkspace(cwd);
      if (!key) return null;
      const configText = await readFile(join(dir, "config.json"), "utf8");
      if (sessionEpoch !== epoch) return null;
      const config = JSON.parse(configText);
      if (!config.workspaces?.some((row: { workspace_key?: string }) => row.workspace_key === key)) return null;
      const path = command === "daemon-status" ? undefined : ctx.sessionManager.getSessionFile();
      const arg = path ? JSON.stringify({ path, cwd, leaf: ctx.sessionManager.getLeafId() ?? null }) : undefined;
      return await request(dir, arg ? command : "daemon-status", arg, command === "pi-pull" ? 1500 : 350) as History | null;
    } catch (error) {
      if (!(error instanceof DaemonUnavailable)) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
        throw error;
      }
      if (sessionEpoch === epoch && !starting) {
        starting = true;
        void ensureDaemon(dir, cli).catch((error) => {
          console.error("[agent-link] Could not start daemon:", error);
        }).finally(() => { starting = false; });
      }
      return null;
    }
  }

  function stopPolling() {
    sessionEpoch++;
    clearInterval(pollTimer);
    pollTimer = undefined;
  }

  pi.on("session_start", (_event, ctx) => {
    stopPolling();
    const epoch = sessionEpoch;
    const ui = ctx.hasUI ? ctx.ui : undefined;
    const report = (error: unknown) => console.error("[agent-link] Pi sync status refresh failed:", error);
    if (typeof ui?.setWidget !== "function") {
      // Wake the daemon for first sync without polling for a widget this host cannot show.
      void ask("daemon-status", ctx, epoch).catch(report);
      return;
    }
    const refresh = async () => {
      const pending = await ask("pi-preview", ctx, epoch);
      if (sessionEpoch !== epoch || !ctx.isIdle()) return;
      ui.setWidget("agent-link", pending?.warning ? [pending.warning] : pending?.busy
        ? ["Codex 正在回复中，稍后可更新"] : pending?.count
        ? [`检测到 ${pending.count} 轮新问答 · 输入 /sync 更新当前会话`] : undefined);
    };
    const poll = () => { void refresh().catch(report); };
    poll();
    pollTimer = setInterval(poll, 2000);
    pollTimer.unref();
  });
  pi.on("session_shutdown", stopPolling);
  pi.on("before_agent_start", async (_event, ctx) => {
    const pending = await ask("pi-pull", ctx).catch(() => null);
    if (!pending?.turnId || !pending.content) return;
    return { message: { customType: "agent-link", content: pending.content, display: true,
      details: { turnId: pending.turnId } } };
  });
  async function sync(ctx: ExtensionCommandContext, automatic: boolean) {
    const path = ctx.sessionManager.getSessionFile();
    if (!path) return;
    if (process.platform === "win32") {
      try {
        const result = await request(dir, "pi-sync", JSON.stringify({ path, cwd: ctx.cwd,
          leaf: ctx.sessionManager.getLeafId() ?? null }), 15_000) as { appended_turns: number } | null;
        if (automatic && !result?.appended_turns) return;
      } catch (error) {
        if (automatic) {
          if (error instanceof DaemonUnavailable) return;
          throw error;
        }
        if (!(error instanceof DaemonUnavailable)) {
          if (ctx.hasUI) ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
          return;
        }
      }
    }
    await ctx.switchSession(path);
  }

  pi.registerCommand("sync", {
    description: "追加未同步问答并重新读取当前会话",
    handler: async (_args, ctx) => { await ctx.waitForIdle(); await sync(ctx, false); },
  });
  pi.registerCommand("agent-link-sync-idle", {
    description: "仅在空闲时补齐共享问答（供 Pi Desktop 调用）",
    handler: async (_args, ctx) => {
      if (process.platform !== "win32" || !ctx.isIdle() || !ctx.sessionManager.getSessionFile()) return;
      const pending = await ask("pi-preview", ctx);
      if (pending?.warning) throw new Error(pending.warning);
      if (!pending?.count || pending.busy || !ctx.isIdle()) return;
      await sync(ctx, true);
    },
  });
}
