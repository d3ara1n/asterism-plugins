# Harbor for Asterism

Run a configured model through the builtin General Agent with one Docker shell resource per trial. Asterism owns the live session; Harbor 0.28.0 owns the environment, deadlines and verifier. Runs are local, serial and never automatically uploaded. This package requires a development host supporting the `CreateAgent.unattended` contract; installing the prior released API alone is insufficient.

## Windows setup

Enable Linux containers and Docker Desktop integration for Ubuntu-24.04. In that distribution install uv and run:

```sh
mkdir -p ~/asterism-eval && cd ~/asterism-eval
uv venv --python 3.12
source .venv/bin/activate
uv pip install harbor==0.28.0
harbor run -t hello-world/hello-world -a oracle
harbor run -t hello-world/hello-world -a nop
```

Expect 1 and 0 respectively. In Windows run the workspace build, add the `plugins/harbor` directory in development plugin settings, restart and configure a tool-capable model. Open Harbor on Home, select Quick check and the model, and start. Check that the trial session used the container shell. Reopen Harbor, inspect the trial, then use Recent runs after restart. Stop during a separate test to check cleanup; interruption must produce no overall accuracy.

## Interpreting results

- Quick check uses a pinned hello-world package. The time multipliers default to 2/1/5 for build, agent and verification. It is a connectivity check, not a benchmark.
- The Terminal-Bench 2.1 pilot selects `write-compressor`, `log-summary-date-ranges` and `regex-log` once each. This fixed development subset does not estimate full-suite accuracy.
- Full runs use the pinned 89-task release, five independent trials per task, default timeout and resource settings, no retry. A full run consumes 445 trials and requires a second confirmation. Do not change the model connection, role, linked resources or session inputs during a run. Use a dedicated profile and an isolated machine for untrusted tasks. Tool restrictions are not an OS sandbox.
- Only complete coverage produces a local accuracy. Errors remain in the denominator. The report retains raw unavailable rewards separately from failed tests. The local selection uses the full model expression; reports and trajectories use its final name. A published reference row is a system comparison, not a paired harness effect. See [submission rules](https://github.com/harbor-framework/terminal-bench-2-1/blob/main/leaderboard/SUBMIT.md) before considering public submission. No official judging or submission is performed.

Reports are saved in the plugin data directory under `reports/`. Copy report exports local JSON. Review model labels, paths and session identifiers before sharing. Harbor keeps raw artifacts in `~/asterism-eval/jobs/desktop-*/` on WSL. A completed turn writes `agent/desktop.json` and an ATIF export of visible text and tool records through the end position. Private reasoning is omitted. Token counts use reported model completions, not billing totals. Raw tool results can contain sensitive data; do not publish them without review.

[Evaluation roadmap](plans/todo-2026-12-15-terminal-bench.md)
