# Harbor for Asterism

Evaluate the unmodified Asterism harness on [Harbor](https://harborframework.com) benchmarks (including Terminal-Bench 2.1), export official **ATIF-v1.8** trajectories, compare harness runs per task, audit submission readiness, and upload public runs to Harbor Hub for leaderboard submissions.

## Architecture

- **Evaluate Asterism as shipped**: each trial runs Asterism's native headless runtime (`dist/main/headless.js`) inside the Harbor task sandbox via `BaseInstalledAgent`, using a clean ephemeral `--data-dir`. The Agent starts with a native `Directory` resource rooted at the task working directory and keeps full native capabilities (`resource_create`, `Terminal`, `SubagentPool`, `Note`, `Todo`, child `Agent`s, skills, `update_steps`).
- **Non-interactive host boundary**: `headless.js` starts `ApplicationService` with `interactive: false`, omitting only `requiresInteraction` tools (`ask_user`) while leaving every other capability intact.
- **Unified Entry contract**: the plugin registers `asterism.harbor/trial` via `defineEntry` / `implementEntry`. Headless CLI mounts it directly via `--plugin /path/to/plugins/harbor` with no prior desktop GUI registration required.
- **Standard Harbor workflow**: `python/asterism_harbor/agent.py` implements Harbor's `BaseInstalledAgent` (`SUPPORTS_ATIF = True`) and works with local Docker as well as cloud sandboxes (`modal`, `daytona`, `e2b`).

## 1. Build prerequisites

If you are developing against an unreleased `asterism` checkout, place `asterism` and `asterism-plugins` as sibling directories (see [Local testing](../../README.md#against-an-unreleased-sibling-asterism-development-checkout)).

1. Build the portable pure-Node headless runtime in `asterism`:
   ```sh
   cd /path/to/asterism
   npm run package:headless
   ```
   This writes a self-contained pure-Node bundle (no Electron, Chromium, or React) to `/path/to/asterism/dist/headless`.
2. Build `@asterism-plugins/harbor` in `asterism-plugins`:
   ```sh
   cd /path/to/asterism-plugins
   npm run typecheck
   npm test
   npm run build
   ```

## 2. Verify locally without Docker

You can verify entry discovery, end-to-end headless execution, and strict Harbor `ATIF-v1.8` schema validation on any machine with Node 22+ and `uv` (no Docker required):

```sh
# 1. Confirm headless discovers asterism.harbor/trial directly via --plugin
node /path/to/asterism/dist/main/headless.js entries \
  --plugin /path/to/asterism-plugins/plugins/harbor \
  --no-user-skills

# 2. Validate exported ATIF-v1.8 trajectories with Harbor's Pydantic model
PYTHONPATH=/path/to/asterism-plugins/plugins/harbor/python \
uv run --with harbor python3 -c "
import json, sys
from pathlib import Path
from harbor.models.trajectories.trajectory import Trajectory
t = Trajectory.model_validate(json.loads(Path(sys.argv[1]).read_text()))
print(t.schema_version, len(t.steps), t.final_metrics)
" /path/to/trajectory.json
```

## 3. Run Harbor evaluations (Docker or cloud sandboxes)

Install the Harbor CLI (for example `uv tool install harbor`). Choose `-e docker` on a machine with Docker, or a cloud sandbox (`-e modal`, `-e daytona`, `-e e2b`) on machines without local Docker.

### Provider credentials

`AsterismAgent` reads standard provider environment variables and generates a clean Asterism v24 `configuration.json` inside each task container's ephemeral `--data-dir`:

| Model prefix (`-m`) | Asterism protocol | API key env var | Optional base URL env var |
| --- | --- | --- | --- |
| `openai/<model>` | `openai-responses` | `OPENAI_API_KEY` | `OPENAI_BASE_URL` |
| `anthropic/<model>` | `anthropic` | `ANTHROPIC_API_KEY` | `ANTHROPIC_BASE_URL` |
| `google/<model>` / `gemini/<model>` | `google` | `GEMINI_API_KEY` | `GOOGLE_BASE_URL` / `GEMINI_BASE_URL` |
| `openrouter/<model>` | `openai-completions` | `OPENROUTER_API_KEY` | `OPENROUTER_BASE_URL` |
| `<custom>/<model>` | `openai-completions` | `<CUSTOM>_API_KEY` or `ASTERISM_API_KEY` | `<CUSTOM>_BASE_URL` or `ASTERISM_BASE_URL` |

You can also override provider parameters explicitly via `--ak protocol=...`, `--ak base_url=...`, or `--ak context_window=...`.

### Quick connectivity check (`hello-world`)

```sh
PYTHONPATH=/path/to/asterism-plugins/plugins/harbor/python \
harbor run \
  -t hello-world/hello-world \
  --agent-import-path asterism_harbor.agent:AsterismAgent \
  -m openai/gpt-5 \
  --ak headless_bundle_path=/path/to/asterism/dist/headless \
  --ak harbor_plugin_path=/path/to/asterism-plugins/plugins/harbor \
  -e docker \
  -k 1
```

### Full Terminal-Bench 2.1 run and leaderboard submission

```sh
PYTHONPATH=/path/to/asterism-plugins/plugins/harbor/python \
harbor run \
  -d terminal-bench/terminal-bench-2-1 \
  --agent-import-path asterism_harbor.agent:AsterismAgent \
  -m openai/gpt-5 \
  --ak reasoning_effort=high \
  --ak role=general \
  --ak headless_bundle_path=/path/to/asterism/dist/headless \
  --ak harbor_plugin_path=/path/to/asterism-plugins/plugins/harbor \
  -e modal \
  -k 5 \
  -n 16 \
  --upload --public
```

Optional `--ak` harness experiment flags:

- `role=<agent-id>`: select a built-in or configured Agent role (defaults to `general`).
- `reasoning_effort=off|minimal|low|medium|high|xhigh|max`: override thinking level.
- `creations=<id1>,<id2>`: pre-attach additional initial resources (for example `asterism.builtin/terminal.create,asterism.builtin/subagent-pool.create`) to compare against default on-demand creation.
- `extra_plugins=<dir1>,<dir2>`: install companion plugins (for example `plugins/apply-patch`) inside the task container for controlled harness A/B comparisons.

To upload a completed local job later and open a leaderboard PR:

```sh
harbor upload /path/to/jobs/<job-name> --public
```

Then follow the benchmark's official leaderboard submission repository instructions using the uploaded public job reference.

## 4. Desktop Harbor workbench

1. Add `plugins/harbor` in Asterism's plugin settings and restart Asterism.
2. Open **Settings → Harbor** and configure:
   - **Harbor CLI**: `harbor` (or an explicit path to your `uv`/venv binary)
   - **Jobs directory**: defaults to `~/.harbor/jobs`
   - **Headless bundle path**: `/path/to/asterism/dist/headless`
   - **Extra container plugins**: optional companion plugin directories (one per line)
3. Open the **Harbor** main view to:
   - **Jobs**: browse Harbor job directories, inspect per-trial rewards/tokens/costs/ATIF status, review the **Submission Readiness Audit**, and run `harbor upload` (public or private).
   - **New Job**: launch and monitor standard `harbor run` jobs against `docker`, `modal`, `daytona`, or `e2b`.
   - **Compare**: select any two Harbor jobs for a paired task-by-task A/B comparison (improved/regressed/tied tasks, accuracy delta, and cost delta).
