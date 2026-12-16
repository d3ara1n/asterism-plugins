import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, dirname, resolve } from "node:path";

const pluginDir = import.meta.dirname;
const repoRoot = resolve(pluginDir, "../..");
const dockerfile = resolve(pluginDir, "eval.Dockerfile");
const outputDir = resolve(process.env.HARBOR_RUNTIME_OUT_DIR || resolve(repoRoot, "dist/harbor"));
const platform = process.env.HARBOR_PLATFORM || "linux/amd64";

const nodeDir = dirname(process.execPath);
const env = {
  ...process.env,
  PATH: process.env.PATH ? `${nodeDir}${delimiter}${process.env.PATH}` : nodeDir,
};
const options = { cwd: repoRoot, env, stdio: "inherit" };

function runNpm(args) {
  const npmExecPath = process.env.npm_execpath;
  if (npmExecPath && /\.[cm]?js$/iu.test(npmExecPath)) {
    execFileSync(process.execPath, [npmExecPath, ...args], options);
    return;
  }
  execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", args, options);
}

let headlessDir;
if (process.env.ASTERISM_HEADLESS_DIR?.trim()) {
  headlessDir = resolve(process.env.ASTERISM_HEADLESS_DIR.trim());
  if (!existsSync(resolve(headlessDir, "package.json"))) {
    throw new Error(`ASTERISM_HEADLESS_DIR does not contain a packaged headless bundle (missing package.json): ${headlessDir}`);
  }
} else {
  const sourceDir = resolve(process.env.ASTERISM_SOURCE_DIR?.trim() || resolve(repoRoot, "../asterism"));
  if (!existsSync(resolve(sourceDir, "package.json"))) {
    throw new Error(
      `Asterism source checkout not found at ${sourceDir}. `
      + "Set ASTERISM_SOURCE_DIR to an Asterism checkout, or ASTERISM_HEADLESS_DIR to an existing portable headless bundle.",
    );
  }
  runNpm(["--prefix", sourceDir, "run", "package:headless"]);
  headlessDir = resolve(sourceDir, "dist/headless");
}

runNpm(["--prefix", repoRoot, "run", "build", "--workspace", "@asterism-plugins/harbor"]);

execFileSync("docker", [
  "build",
  "--platform", platform,
  "-f", dockerfile,
  "--output", `type=local,dest=${outputDir}`,
  headlessDir,
], options);
