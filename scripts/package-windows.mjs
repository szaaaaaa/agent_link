// Build with npm run build first. Optional: ISCC, NODE_LICENSE and AGENT_LINK_RELEASE_DIR.
import { execFileSync } from "node:child_process";
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "win32" || process.arch !== "x64") throw new Error("Build the Windows x64 installer from Windows x64");
const root = fileURLToPath(new URL("../", import.meta.url));
const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const output = resolve(process.env.AGENT_LINK_RELEASE_DIR || join(root, "release"));
const compiler = process.env.ISCC || join(process.env.LOCALAPPDATA, "Programs", "Inno Setup 6", "ISCC.exe");
const stage = await mkdtemp(join(tmpdir(), "agent-link-windows-"));
try {
  const paths = ["package.json", ...pkg.files, ...Object.keys(pkg.dependencies ?? {}).map((name) => join("node_modules", name))];
  for (const path of paths) {
    const to = join(stage, path);
    await mkdir(dirname(to), { recursive: true });
    await cp(join(root, path), to, { recursive: true });
  }
  await copyFile(process.execPath, join(stage, "node.exe"));
  const localLicense = process.env.NODE_LICENSE;
  if (localLicense) await copyFile(localLicense, join(stage, "NODE-LICENSE.txt"));
  else {
    const result = await fetch(`https://raw.githubusercontent.com/nodejs/node/${process.version}/LICENSE`,
      { signal: AbortSignal.timeout(20_000) });
    if (!result.ok) throw new Error("Could not fetch the Node license; provide the matching file with NODE_LICENSE");
    await writeFile(join(stage, "NODE-LICENSE.txt"), await result.text());
  }
  execFileSync(compiler, [`/DStage=${stage}`, `/DOutput=${output}`, `/DAppVersion=${pkg.version}`,
    join(root, "integrations", "windows-settings", "installer.iss")], { stdio: "inherit", timeout: 180_000 });
} finally {
  await rm(stage, { recursive: true, force: true, maxRetries: 4 });
}
