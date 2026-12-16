# Harbor for Asterism

Evaluate the unmodified Asterism harness on [Harbor](https://harborframework.com) benchmarks (including Terminal-Bench 2.1), export official **ATIF-v1.8** trajectories, compare harness runs per task, audit submission readiness, and upload public runs to Harbor Hub for leaderboard submissions.

## Architecture

- **Evaluate Asterism as shipped**: each trial runs Asterism's native headless runtime (`dist/headless.js`) inside the Harbor task sandbox via `BaseInstalledAgent`, using an isolated `--data-dir` and `--no-user-skills` inside the container. The Agent starts with a native `Directory` resource rooted at the task working directory and keeps full native capabilities (`resource_create`, `Terminal`, `SubagentPool`, `Note`, `Todo`, child `Agent`s, skills, `update_steps`).
- **Explicit evaluation profile**: each trial uses the supplied host and Builtin configurations. Asterism resolves models, role inheritance, and thinking defaults.
- **Non-interactive host boundary**: headless mode registers no user interaction provider by default, omitting only `requiresInteraction` tools (`ask_user`) while leaving every other capability intact.
- **Dedicated Headless Command + Entry reuse**: the plugin registers `asterism.harbor/trial` via `defineHeadlessCommand` / `implementHeadlessCommand`, reuses `ConversationEntry` for session assembly, exports `ATIF-v1.8` directly from native Asterism execution records, and is mounted in containers via `--plugin`.
- **Standard Harbor workflow**: `python/asterism_harbor/agent.py` implements Harbor's `BaseInstalledAgent` (`SUPPORTS_ATIF = True`) and works with local Docker as well as cloud sandboxes (`modal`, `daytona`, `e2b`).

## 1. Build prerequisites

If you are developing against an unreleased `asterism` checkout, place `asterism` and `asterism-plugins` as sibling directories (see [Local testing](../../README.md#against-an-unreleased-sibling-asterism-development-checkout)).

From the `asterism-plugins` root, with Docker running:

```sh
npm --workspace @asterism-plugins/harbor run prepare:runtime
```

By default this builds `@asterism-app/headless` from the sibling `../asterism` checkout (override with `ASTERISM_SOURCE_DIR`), builds `@asterism-plugins/harbor`, and writes `dist/harbor/headless.tgz` (override output directory with `HARBOR_RUNTIME_OUT_DIR`). If you already have a packaged portable headless directory and do not need an `asterism` source checkout, set `ASTERISM_HEADLESS_DIR=/path/to/headless` to skip building `../asterism`.

Reuse the same `headless.tgz` across trials and rebuild after changing the harness. The archive includes Node 24 and production dependencies built for Linux (Debian Bullseye, `glibc >= 2.31`, default `--platform linux/amd64`; override with `HARBOR_PLATFORM`, for example `linux/arm64`). Task images need compatible system libraries and `tar`/`gzip`, not npm, Node, or compilers. Alpine/musl is not supported. `headless_bundle_path` takes this archive, not a directory.

## 2. Verify locally without Docker

You can verify command discovery and strict Harbor `ATIF-v1.8` schema validation on any machine with Node 24 and `uv` (no Docker required):

```sh
# 1. Confirm headless discovers asterism.harbor/trial directly via --plugin
node /path/to/asterism/dist/headless/dist/headless.js commands \
  --data-dir /tmp/asterism-harbor-check \
  --no-user-skills \
  --plugin /path/to/asterism-plugins/plugins/harbor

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

Install the Harbor CLI (for example `uv tool install harbor==0.28.0`). Choose `-e docker` on a machine with Docker, or a cloud sandbox (`-e modal`, `-e daytona`, `-e e2b`) on machines without local Docker.

### Model configuration

Prepare two fixed files outside the plugin directory. Pass both paths explicitly on the machine running Harbor; the adapter does not search desktop data or read `ASTERISM_CONFIG_PATH`. Keep the files unchanged for the duration of the job. Both files are copied into each sandbox, so use evaluation-only credentials and settings.

| Required agent argument | File to supply | Destination under the trial data directory |
| --- | --- | --- |
| `config_path` | Asterism host configuration with the provider and model catalog | `configuration.json` |
| `builtin_config_path` | Full versioned Builtin settings file (`version` and `data`), not just `paradigm` | `extensions/asterism.builtin/.asterism/config.json` |

Use `-m <providerId>/<modelId>` for the main agent. To share a model across roles, set the Builtin `default` role's model and leave other role models unset. Each role keeps its own thinking defaults.

### Quick connectivity check (`hello-world`)

```sh
PYTHONPATH=/path/to/asterism-plugins/plugins/harbor/python \
harbor run \
  -t hello-world/hello-world \
  -a asterism_harbor.agent:AsterismAgent \
  -m openai/gpt-5 \
  --ak headless_bundle_path=/path/to/asterism-plugins/dist/harbor/headless.tgz \
  --ak config_path=/path/to/configuration.json \
  --ak builtin_config_path=/path/to/builtin.json \
  --ak harbor_plugin_path=/path/to/asterism-plugins/plugins/harbor \
  -e docker \
  -k 1
```

### Full Terminal-Bench 2.1 run and leaderboard submission

```sh
PYTHONPATH=/path/to/asterism-plugins/plugins/harbor/python \
harbor run \
  -d terminal-bench/terminal-bench-2-1 \
  -a asterism_harbor.agent:AsterismAgent \
  -m openai/gpt-5 \
  --ak reasoning_effort=high \
  --ak role=general \
  --ak headless_bundle_path=/path/to/asterism-plugins/dist/harbor/headless.tgz \
  --ak config_path=/path/to/configuration.json \
  --ak builtin_config_path=/path/to/builtin.json \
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
   - **Headless runtime archive (.tgz)**: `/path/to/asterism-plugins/dist/harbor/headless.tgz`
   - **Host configuration.json path**: required evaluation host configuration
   - **Builtin config.json path**: required versioned Builtin settings file
   - **Extra container plugins**: optional companion plugin directories (one per line)
3. Open the **Harbor** main view to:
   - **Jobs**: browse Harbor job directories, inspect per-trial rewards/tokens/costs/ATIF status, review the **Submission Readiness Audit**, and run `harbor upload` (public or private).
   - **New Job**: launch and monitor standard `harbor run` jobs against `docker`, `modal`, `daytona`, or `e2b`.
   - **Compare**: select any two Harbor jobs for a paired task-by-task A/B comparison (improved/regressed/tied tasks, accuracy delta, and cost delta).
