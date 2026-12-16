import { resolve, delimiter } from "node:path";
import { execFileSync } from "node:child_process";

// Reuse the invoking npm CLI even when another npm is first on PATH.
if (process.platform === "win32") {
  process.env.PATH = resolve(process.env.npm_execpath, "../../../..") + delimiter + process.env.PATH;
}
const source = resolve(process.env.ASTERISM_SOURCE_DIR || "../asterism");
const options = { stdio: "inherit" };
const npm = (...args) => execFileSync(process.execPath, [process.env.npm_execpath, ...args], options);
npm("--prefix", source, "run", "package:headless");
npm("run", "build", "--workspace", "@asterism-plugins/harbor");
execFileSync("docker", [
  "build", "--platform", "linux/amd64", "-f", "plugins/harbor/eval.Dockerfile",
  "--output", "type=local,dest=dist/harbor", resolve(source, "dist/headless"),
], options);
