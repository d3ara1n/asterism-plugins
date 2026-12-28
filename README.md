# Asterism Plugins

This workspace contains official companion plugins for Asterism. Use the npm package name in Asterism's plugin manager for a published plugin. For development or an unpublished plugin, build and load the directory locally (or pass `--plugin` to the Asterism headless CLI).

## Releases

Each `plugins/<name>` workspace versions independently. Keep its source version at `0.0.0` and use `"private": true` during development. To make a plugin eligible, remove `private` in a `feat(<name>): ...` commit. Include the `asterism-plugin` keyword for [marketplace registration](https://github.com/d3ara1n/asterism-marketplace). Publishing does not register a listing.

Pushes to `main` and manual runs of **Publish** on `main` test and build the workspace and check the npm file selection before publication. Configure npm trusted publishing for `d3ara1n/asterism-plugins` and `publish.yml` for each public package. Publishing uses GitHub OIDC with provenance. GitHub needs permission to write tags.

Use the plugin directory name as the commit scope. Comma-separated scopes target multiple plugins. `fix` raises patch, `feat` raises minor, and `!` or a `BREAKING CHANGE:` footer raises major. Other commits do not trigger publication. The highest impact since the last release wins once. A first release counts from the first public commit, starting at `0.0.0`. A first `feat` therefore yields `0.1.0`.

With full history and tags, `node .github/scripts/auto-publish.mjs` previews the plan from committed history and public npm metadata. The npm `latest` version must agree with the highest stable `@asterism-plugins/<name>@<version>` tag. The workflow stamps the release version only for publication, then tags the source commit without writing back to `main`. If a tag push fails after publication, confirm the exact published source and restore its missing tag before rerunning.

## Local testing

### Against a released Asterism host (standard)

1. Choose an [Asterism release](https://github.com/d3ara1n/asterism/releases) whose **Plugin packages** match the `@asterism-app/*` versions pinned in the root [package.json](package.json). Install that release. No Asterism source checkout is required.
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
