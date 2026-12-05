import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parse } from "smol-toml";
import type { Agent } from "../adapters/types.js";
import { normalizeWorkspace } from "../core/workspace.js";

export const pluginModeFile = (dir: string) => join(dir, "plugin-mode.json");
export const agyConfigDir = () => join(homedir(), ".gemini", "config");

function read(path: string): string | undefined {
  try { return readFileSync(path, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

export function pluginEnabled(dir: string, agent: Agent): boolean {
  try {
    const mode = read(pluginModeFile(dir));
    if (agent === "antigravity") {
      const home = agyConfigDir();
      const manifest = read(join(home, "plugins", "agent-link", "plugin.json"));
      if (manifest === undefined) {
        if (mode !== undefined) return false;
        // Legacy installs may migrate just Antigravity; uninstalling that plugin must not resume queued Hooks.
        if (read(join(dir, "agy-hooks.before-plugin-mode.json")) === undefined) return true;
        return !!JSON.parse(read(join(home, "hooks.json")) ?? "{}")["agent-link"];
      }
      const config = JSON.parse(read(join(home, "config.json")) ?? "{}");
      const enabled = config.plugins?.["agent-link"]?.enabled;
      return JSON.parse(manifest)?.name === "agent-link" && (enabled === true || enabled === undefined);
    }
    if (mode === undefined) return true; // Existing installs keep their direct Hook setup.
    const { piPackage } = JSON.parse(mode);
    if (typeof piPackage !== "string" || !normalizeWorkspace(piPackage)) return false;
    if (agent === "codex") {
      const home = resolve(process.env.CODEX_HOME || join(homedir(), ".codex"));
      const config = parse(read(join(home, "config.toml")) ?? "");
      return (config.plugins as Record<string, { enabled?: boolean }> | undefined)?.["agent-link@agent-link-local"]?.enabled === true;
    }
    const settings = join(resolve(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent")), "settings.json");
    const config = JSON.parse(read(settings) ?? "{}");
    if (!Array.isArray(config.packages)) return false;
    return config.packages.some((entry: unknown) => {
      const row = entry as { source?: unknown; extensions?: unknown; autoload?: unknown } | null;
      const source = typeof entry === "string" ? entry : row?.source;
      if (typeof source !== "string" || normalizeWorkspace(resolve(dirname(settings), source)) !== normalizeWorkspace(piPackage) || row?.autoload === false) return false;
      // Pi's resource picker emits a negative filter on disable. Unknown filters fail closed.
      return row?.extensions === undefined || (Array.isArray(row.extensions) && row.extensions.length === 1 &&
        typeof row.extensions[0] === "string" &&
        /^\+?(?:\.\/)?integrations\/pi-extension\/index\.ts$/.test(row.extensions[0].replaceAll("\\", "/")));
    });
  } catch { return false; }
}
