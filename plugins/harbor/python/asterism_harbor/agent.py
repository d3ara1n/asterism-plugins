"""Standard Harbor BaseInstalledAgent running native Asterism headless inside task sandboxes.

Each evaluation supplies both the host configuration and the versioned asterism.builtin settings.
The adapter stages both files unchanged in the isolated data directory before starting headless.

Usage with Harbor CLI (Docker, Modal, Daytona, E2B):
    PYTHONPATH=/path/to/plugins/harbor/python harbor run \\
      -d terminal-bench/terminal-bench-2-1 \\
      -a asterism_harbor.agent:AsterismAgent \\
      -m openai/gpt-5 \\
      --ak headless_bundle_path=/path/to/asterism-plugins/dist/harbor/headless.tgz \\
      --ak config_path=/path/to/configuration.json \\
      --ak builtin_config_path=/path/to/builtin.json \\
      -e modal -k 5 --upload --public
"""

from __future__ import annotations

import json
import os
import shlex
import tarfile
import tempfile
from pathlib import Path
from typing import Any

from harbor.agents.installed.base import BaseInstalledAgent
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext
from harbor.models.trajectories.trajectory import Trajectory

_REMOTE_ROOT = "/opt/asterism"
_REMOTE_HEADLESS = f"{_REMOTE_ROOT}/headless"
_REMOTE_PLUGIN = f"{_REMOTE_ROOT}/plugins/harbor"
_REMOTE_EXTRA_PLUGINS = f"{_REMOTE_ROOT}/plugins/extra"
_REMOTE_DATA_DIR = "/tmp/asterism-trial"
_REMOTE_BUILTIN_DIR = f"{_REMOTE_DATA_DIR}/extensions/asterism.builtin/.asterism"
_REMOTE_LOGS_DIR = "/logs/agent"


def _pack_directory(source: Path, dest_tar: Path) -> None:
    def _filter(info: tarfile.TarInfo) -> tarfile.TarInfo | None:
        parts = Path(info.name).parts
        if "node_modules" in parts or ".git" in parts or "__pycache__" in parts:
            return None
        return info

    with tarfile.open(dest_tar, "w:gz") as tar:
        tar.add(source, arcname=".", filter=_filter)


def _configuration_file(option: str, value: str | None) -> Path:
    if not value or not value.strip():
        raise ValueError(f"Missing required --ak {option}=<file>.")
    path = Path(value).expanduser().resolve()
    if not path.is_file():
        raise FileNotFoundError(f"{option} file not found: {path}")
    try:
        document = json.loads(path.read_text(encoding="utf-8"))
    except ValueError as error:
        raise ValueError(f"Invalid JSON for {option}: {path}") from error
    # Check file identity; the runtime owns schema versions, migrations and role resolution.
    version = document.get("version") if isinstance(document, dict) else None
    if not isinstance(document, dict) or isinstance(version, bool) or not isinstance(version, int):
        raise ValueError(f"Expected a versioned JSON object for {option}: {path}")
    if option == "builtin_config_path":
        if not isinstance(document.get("data"), dict):
            raise ValueError(f"Expected versioned asterism.builtin settings with a data object: {path}")
    elif not all(isinstance(document.get(key), list) for key in ("languageModelProviders", "languageModels")):
        raise ValueError(f"Expected Asterism host configuration.json: {path}")
    return path


class AsterismAgent(BaseInstalledAgent):
    """Runs the unmodified Asterism headless runtime inside Harbor sandboxes."""

    SUPPORTS_ATIF = True

    def __init__(
        self,
        logs_dir: Path,
        model_name: str | None = None,
        headless_bundle_path: str | None = None,
        harbor_plugin_path: str | None = None,
        config_path: str | None = None,
        builtin_config_path: str | None = None,
        extra_plugins: str | list[str] | None = None,
        role: str = "general",
        reasoning_effort: str | None = None,
        creations: str | list[str] | None = None,
        **kwargs: Any,
    ) -> None:
        super().__init__(logs_dir=logs_dir, model_name=model_name, **kwargs)
        raw_bundle = (headless_bundle_path or os.environ.get("ASTERISM_HEADLESS_BUNDLE", "")).strip()
        self._headless_bundle = Path(raw_bundle).expanduser() if raw_bundle else None
        default_plugin = Path(__file__).resolve().parents[2]
        self._harbor_plugin = Path(harbor_plugin_path).expanduser() if harbor_plugin_path else default_plugin
        self._config_path = _configuration_file("config_path", config_path)
        self._builtin_config_path = _configuration_file("builtin_config_path", builtin_config_path)
        if isinstance(extra_plugins, str):
            self._extra_plugins = [Path(p.strip()).expanduser() for p in extra_plugins.split(",") if p.strip()]
        else:
            self._extra_plugins = [Path(p).expanduser() for p in (extra_plugins or [])]
        if isinstance(creations, str):
            self._creations = [c.strip() for c in creations.split(",") if c.strip()]
        else:
            self._creations = list(creations or [])
        self._role = role
        self._reasoning_effort = reasoning_effort

    def _require_headless_archive(self) -> Path:
        if self._headless_bundle is None or not self._headless_bundle.is_file():
            target = str(self._headless_bundle) if self._headless_bundle is not None else "<unset>"
            raise FileNotFoundError(
                f"Harbor evaluation archive not found at '{target}'. "
                "Run `npm --workspace @asterism-plugins/harbor run prepare:runtime` in asterism-plugins "
                "and pass --ak headless_bundle_path=..."
            )
        return self._headless_bundle

    @staticmethod
    def name() -> str:
        return "asterism"

    def version(self) -> str:
        archive_path = self._require_headless_archive()
        with tarfile.open(archive_path, "r|gz") as archive:
            for member in archive:
                if Path(member.name).parts == ("package.json",) and member.isfile():
                    manifest = archive.extractfile(member)
                    assert manifest is not None
                    return str(json.load(manifest)["version"])
        raise ValueError("Missing package.json in Harbor evaluation archive.")

    async def install(self, environment: BaseEnvironment) -> None:
        archive_path = self._require_headless_archive()
        if not (self._harbor_plugin / "dist").is_dir():
            raise FileNotFoundError(
                f"Built @asterism-plugins/harbor artifact not found at '{self._harbor_plugin}/dist'. "
                "Run `npm run build` in asterism-plugins first."
            )

        await self.exec_as_root(
            environment,
            command=f"mkdir -p {_REMOTE_HEADLESS} {_REMOTE_PLUGIN} {_REMOTE_EXTRA_PLUGINS} {_REMOTE_LOGS_DIR}",
        )

        with tempfile.TemporaryDirectory(prefix="asterism-harbor-stage-") as tmp:
            tmp_dir = Path(tmp)
            plugin_tar = tmp_dir / "harbor-plugin.tar.gz"
            _pack_directory(self._harbor_plugin, plugin_tar)

            await environment.upload_file(archive_path, "/tmp/asterism-headless.tar.gz")
            await environment.upload_file(plugin_tar, "/tmp/asterism-harbor-plugin.tar.gz")

            extra_cmds = []
            for idx, extra_path in enumerate(self._extra_plugins):
                extra_tar = tmp_dir / f"extra-{idx}.tar.gz"
                _pack_directory(extra_path, extra_tar)
                remote_tar = f"/tmp/asterism-extra-{idx}.tar.gz"
                remote_dir = f"{_REMOTE_EXTRA_PLUGINS}/{idx}"
                await environment.upload_file(extra_tar, remote_tar)
                extra_cmds.append(f"mkdir -p {remote_dir} && tar -xzf {remote_tar} -C {remote_dir} && rm -f {remote_tar}")

        setup_script = " && ".join([
            f"tar -xzf /tmp/asterism-headless.tar.gz -C {_REMOTE_HEADLESS}",
            "rm -f /tmp/asterism-headless.tar.gz",
            f"tar -xzf /tmp/asterism-harbor-plugin.tar.gz -C {_REMOTE_PLUGIN}",
            "rm -f /tmp/asterism-harbor-plugin.tar.gz",
            *extra_cmds,
        ])
        await self.exec_as_root(environment, command=f"set -e; {setup_script}")

    async def run(
        self,
        instruction: str,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> None:
        cwd_res = await self.exec_as_agent(environment, command="pwd")
        task_cwd = (cwd_res.stdout or "/app").strip().splitlines()[-1].strip() or "/app"

        trial_input = {
            "instruction": instruction,
            "cwd": task_cwd,
            "agent": self._role,
            "model": self.model_name or None,
            "thinking": self._reasoning_effort,
            "creations": self._creations,
            "agentName": self.name(),
            "agentVersion": self.version(),
            "modelLabel": self.model_name or None,
            "trajectoryPath": f"{_REMOTE_LOGS_DIR}/trajectory.json",
            "metadataPath": f"{_REMOTE_LOGS_DIR}/trial-meta.json",
        }

        with tempfile.TemporaryDirectory(prefix="asterism-trial-cfg-") as tmp:
            in_file = Path(tmp) / "input.json"
            in_file.write_text(json.dumps(trial_input, indent=2), encoding="utf-8")

            await self.exec_as_agent(
                environment,
                command=f"rm -rf {_REMOTE_DATA_DIR} && mkdir -p {_REMOTE_BUILTIN_DIR} {_REMOTE_LOGS_DIR}",
            )
            await environment.upload_file(self._config_path, f"{_REMOTE_DATA_DIR}/configuration.json")
            await environment.upload_file(self._builtin_config_path, f"{_REMOTE_BUILTIN_DIR}/config.json")
            await environment.upload_file(in_file, f"{_REMOTE_DATA_DIR}/input.json")

        plugin_flags = [f"--plugin {shlex.quote(_REMOTE_PLUGIN)}"]
        for idx in range(len(self._extra_plugins)):
            plugin_flags.append(f"--plugin {shlex.quote(f'{_REMOTE_EXTRA_PLUGINS}/{idx}')}")

        launcher = f"{_REMOTE_HEADLESS}/node"
        stdout_log = shlex.quote(f"{_REMOTE_LOGS_DIR}/headless-stdout.json")
        stderr_log = shlex.quote(f"{_REMOTE_LOGS_DIR}/headless-stderr.log")
        cmd = (
            f"{launcher} {shlex.quote(f'{_REMOTE_HEADLESS}/dist/headless.js')} "
            f"run asterism.harbor/trial "
            f"--data-dir {shlex.quote(_REMOTE_DATA_DIR)} "
            f"--no-user-skills "
            f"{' '.join(plugin_flags)} "
            f"--input-file {shlex.quote(f'{_REMOTE_DATA_DIR}/input.json')} "
            f"> {stdout_log} "
            f"2> {stderr_log}; "
            f"rc=$?; "
            f'if [ "$rc" -ne 0 ]; then tail -c 4096 {stderr_log} >&2 2>/dev/null || true; fi; '
            f'exit "$rc"'
        )
        result = await self.exec_as_agent(environment, command=cmd)
        if result.return_code != 0:
            detail = (result.stderr or "").strip()
            suffix = f"\n{detail}" if detail else ""
            raise RuntimeError(f"Asterism headless trial exited with status {result.return_code}.{suffix}")

    def populate_context_post_run(self, context: AgentContext) -> None:
        trajectory_file = self.logs_dir / "trajectory.json"
        if trajectory_file.is_file():
            raw = json.loads(trajectory_file.read_text(encoding="utf-8"))
            trajectory = Trajectory.model_validate(raw)
            metrics = trajectory.final_metrics
            if metrics:
                context.n_input_tokens = metrics.total_prompt_tokens
                context.n_output_tokens = metrics.total_completion_tokens
                context.n_cache_tokens = metrics.total_cached_tokens
                context.cost_usd = metrics.total_cost_usd
        meta_file = self.logs_dir / "trial-meta.json"
        if meta_file.is_file():
            meta = json.loads(meta_file.read_text(encoding="utf-8"))
            context.metadata = {**(context.metadata or {}), "asterism": meta}
