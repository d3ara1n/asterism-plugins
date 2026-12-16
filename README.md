# Asterism Plugins

This workspace contains official companion plugins for Asterism. Clone this repository, build locally, and load the plugin manually in Asterism (or pass `--plugin` to the Asterism headless CLI).

## Local testing

### Against a released Asterism host (standard)

1. Install [Asterism v2.2.0-prerelease.10](https://github.com/d3ara1n/asterism/releases/tag/v2.2.0-prerelease.10), or a later release compatible with its plugin APIs. The workspace pins the `@asterism-app/sdk`, `@asterism-app/builtin-api`, and `@asterism-app/plugin-build` versions listed in the release notes. No Asterism source checkout is required.
2. From this repository, run:
   ```sh
   npm ci
   npm run typecheck
   npm test
   npm run build
   ```
3. In Asterism's plugin settings, add the target plugin package directory (for example `plugins/apply-patch` or `plugins/harbor`), then restart Asterism. For headless execution, pass `--plugin /path/to/plugins/<name>` directly without pre-loading it in the desktop GUI.

### Against an unreleased sibling `asterism` development checkout

When a plugin relies on SDK or `builtin-api` APIs that have not been published to npm yet, link directly to a sibling `asterism` checkout:

1. Clone both repositories side by side under the same parent directory:
   ```text
   workspace/
   ├── asterism/
   └── asterism-plugins/
   ```
2. Build `asterism`'s plugin builder and runtime first:
   ```sh
   cd ../asterism
   npm install
   npm run build
   ```
3. In `asterism-plugins/package.json`, point `devDependencies` at the sibling packages:
   ```json
   "@asterism-app/builtin-api": "file:../asterism/packages/builtin-api",
   "@asterism-app/plugin-build": "file:../asterism/packages/plugin-build",
   "@asterism-app/sdk": "file:../asterism/packages/sdk"
   ```
   Then install with `--legacy-peer-deps` (workspace source versions stay at `0.x` until release automation stamps SemVer versions):
   ```sh
   npm install --legacy-peer-deps
   npm run typecheck
   npm test
   npm run build
   ```
4. To test on another machine using development builds, clone both repos as sibling directories and repeat steps 2–3 (or pack tarballs with `npm pack` inside `asterism/packages/*`).
5. Before targeting a released Asterism build, restore exact published npm versions from the release notes and run `npm install` without `--legacy-peer-deps`.

## Plugins

- [Apply Patch](plugins/apply-patch/README.md): freeform Directory writes and diff receipts.
- [Harbor](plugins/harbor/README.md): native headless Harbor evaluation command (`asterism.harbor/trial`), `BaseInstalledAgent`, ATIF-v1.8 export, paired A/B comparison, and desktop job workbench.
