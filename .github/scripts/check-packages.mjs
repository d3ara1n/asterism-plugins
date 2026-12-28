import { execFileSync } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
import { posix } from "node:path";

// Inspect the actual npm file selection after the workspace build, without rebuilding it.
for (const file of globSync("plugins/*/package.json")) {
  const pkg = JSON.parse(readFileSync(file, "utf8"));
  if (pkg.private) continue;
  const packs = JSON.parse(execFileSync("npm", [
    "pack", "--workspace", pkg.name, "--ignore-scripts", "--dry-run", "--json",
  ], { encoding: "utf8" }));
  const pack = Object.values(packs).find(item => item.name === pkg.name);
  const files = new Set(pack.files.map(item => item.path));
  const artifact = JSON.parse(readFileSync(file.replace("package.json", "dist/artifact.json"), "utf8"));
  if (artifact.id !== pkg.asterism.id) throw new Error(`${pkg.name}: build identity mismatch`);
  const outputs = [artifact.runtime, artifact.storage, artifact.renderer, ...artifact.stylesheets,
    ...Object.values(artifact.public.runtime), ...Object.values(artifact.public.renderer)].filter(Boolean);
  for (const path of ["dist/artifact.json", ...outputs.map(p => `dist/${p}`),
    ...Object.values(pkg.asterism.i18n?.catalogs ?? {}), pkg.asterism.icon].filter(Boolean)) {
    if (!files.has(posix.normalize(path))) throw new Error(`${pkg.name}: npm package omits ${path}`);
  }
  console.log(`${pkg.name}: checked ${files.size} packed files.`);
}
