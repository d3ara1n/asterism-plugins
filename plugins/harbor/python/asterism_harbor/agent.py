"""Standard Harbor BaseInstalledAgent running native Asterism headless inside task sandboxes.

Usage with Harbor CLI (Docker, Modal, Daytona, E2B):
    PYTHONPATH=/path/to/plugins/harbor/python harbor run \\
      -d terminal-bench/terminal-bench-2-1 \\
      --agent-import-path asterism_harbor.agent:AsterismAgent \\
      -m openai/gpt-5 \\
      --ak headless_bundle_path=/path/to/asterism/dist/headless \\
      --ak harbor_plugin_path=/path/to/asterism-plugins/plugins/harbor \\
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
_REMOTE_LOGS_DIR = "/logs/agent"

_PROVIDER_DEFAULTS: dict[str, tuple[str, str, str]] = {
    # provider_prefix -> (asterism_protocol, default_base_url, env_key)
    "openai": ("openai-responses", "https://api.openai.com/v1", "OPENAI_API_KEY"),
    "anthropic": ("anthropic", "https://api.anthropic.com", "ANTHROPIC_API_KEY"),
    "google": ("google", "https://generativelanguage.googleapis.com/v1beta", "GEMINI_API_KEY"),
    "gemini": ("google", "https://generativelanguage.googleapis.com/v1beta", "GEMINI_API_KEY"),
    "openrouter": ("openai-completions", "https://openrouter.ai/api/v1", "OPENROUTER_API_KEY"),
}


def _pack_directory(source: Path, dest_tar: Path) -> None:
    def _filter(info: tarfile.TarInfo) -> tarfile.TarInfo | None:
        parts = Path(info.name).parts
        if "node_modules" in parts or ".git" in parts or "__pycache__" in parts:
            return None
        return info

    with tarfile.open(dest_tar, "w:gz") as tar:
        tar.add(source, arcname=".", filter=_filter)


def _split_model(model_name: str) -> tuple[str, str]:
    if "/" in model_name:
        provider, model_id = model_name.split("/", 1)
        return provider.strip().lower(), model_id.strip()
    return "openai", model_name.strip()


def _resolve_provider(provider: str, overrides: dict[str, Any]) -> tuple[str, str, str]:
    protocol, default_url, default_env = _PROVIDER_DEFAULTS.get(
        provider, ("openai-completions", "", f"{provider.upper()}_API_KEY")
    )
    protocol = str(overrides.get("protocol") or protocol)
    base_url = str(
        overrides.get("base_url")
        or os.environ.get(f"{provider.upper()}_BASE_URL")
        or os.environ.get("ASTERISM_BASE_URL")
        or default_url
    )
    api_key = str(
        overrides.get("api_key")
        or os.environ.get(default_env)
        or os.environ.get("ASTERISM_API_KEY")
        or ""
    )
    if not base_url:
        raise ValueError(f"Base URL required for provider '{provider}'. Set {provider.upper()}_BASE_URL or --ak base_url=...")
    return protocol, base_url, api_key


def build_asterism_configuration(
    model_name: str,
    overrides: dict[str, Any],
) -> tuple[dict[str, Any], str]:
    """Generate a clean v24 Asterism configuration.json targeting the requested provider/model."""
    provider_id, model_id = _split_model(model_name)
    protocol, base_url, api_key = _resolve_provider(provider_id, overrides)
    expression = f"{provider_id}/{model_id}"
    config = {
        "version": 24,
        "mcp": {"servers": []},
        "mcpAuthorizations": {},
        "shell": {"selected": "auto", "profiles": []},
        "sessionEntry": None,
        "sessionLifecycle": {"retentionDays": 30, "sleepDays": 7, "archiveDays": None},
        "showUsage": True,
        "usageBudget": None,
        "disabledSkills": [],
        "messagingConnections": [],
        "webProviders": [],
        "languageModelProviders": [
            {
                "id": provider_id,
                "name": provider_id,
                "protocol": protocol,
                "baseUrl": base_url,
                "enabled": True,
                "auth": "api_key" if api_key else "none",
                "apiKey": api_key,
                "compatibility": [],
            }
        ],
        "languageModels": [
            {
                "providerId": provider_id,
                "modelId": model_id,
                "name": model_id,
                "enabled": True,
                "contextWindow": overrides.get("context_window"),
                "cost": None,
                "compatibility": [],
                "capabilities": {
                    "reasoning": True,
                    "tools": True,
                    "thinkingLevels": ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
                },
                "generation": {
                    "temperature": None,
                    "topP": None,
                    "maxOutputTokens": None,
                },
            }
        ],
    }
    return config, expression


class AsterismAgent(BaseInstalledAgent):
    """Runs the unmodified Asterism headless runtime inside Harbor sandboxes."""

    SUPPORTS_ATIF = True

    def __init__(
        self,
        logs_dir: Path,
        model_name: str | None = None,
        headless_bundle_path: str | None = None,
        harbor_plugin_path: str | None = None,
        extra_plugins: str | list[str] | None = None,
        role: str = "general",
        reasoning_effort: str | None = None,
        creations: str | list[str] | None = None,
        protocol: str | None = None,
        base_url: str | None = None,
        api_key: str | None = None,
        context_window: int | None = None,
        **kwargs: Any,
    ) -> None:
        super().__init__(logs_dir=logs_dir, model_name=model_name, **kwargs)
        self._headless_bundle = Path(
            headless_bundle_path or os.environ.get("ASTERISM_HEADLESS_BUNDLE", "")
        ).expanduser()
        default_plugin = Path(__file__).resolve().parents[2]
        self._harbor_plugin = Path(harbor_plugin_path).expanduser() if harbor_plugin_path else default_plugin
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
        self._overrides = {
            "protocol": protocol,
            "base_url": base_url,
            "api_key": api_key,
            "context_window": context_window,
        }

    @staticmethod
    def name() -> str:
        return "asterism"

    def version(self) -> str:
        pkg_file = self._headless_bundle / "package.json"
        if pkg_file.is_file():
            try:
                return str(json.loads(pkg_file.read_text(encoding="utf-8")).get("version", "0.1.0"))
            except Exception:
                pass
        return "0.1.0"

    async def install(self, environment: BaseEnvironment) -> None:
        if not self._headless_bundle.is_dir():
            raise FileNotFoundError(
                f"Portable Asterism headless bundle not found at '{self._headless_bundle}'. "
                "Run `npm run package:headless` in the asterism repository and pass --ak headless_bundle_path=..."
            )
        if not (self._harbor_plugin / "dist").is_dir():
            raise FileNotFoundError(
                f"Built @asterism-plugins/harbor artifact not found at '{self._harbor_plugin}/dist'. "
                "Run `npm run build` in asterism-plugins first."
            )

        # Ensure Node.js >= 22 is available inside the container.
        await self.exec_as_root(
            environment,
            command=(
                "set -e; "
                "if ! command -v node >/dev/null 2>&1 || [ \"$(node -p 'parseInt(process.versions.node, 10)')\" -lt 22 ]; then "
                "  export DEBIAN_FRONTEND=noninteractive; "
                "  command -v curl >/dev/null 2>&1 || (apt-get update && apt-get install -y curl ca-certificates); "
                "  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && apt-get install -y nodejs; "
                "fi; "
                f"mkdir -p {_REMOTE_HEADLESS} {_REMOTE_PLUGIN} {_REMOTE_EXTRA_PLUGINS} {_REMOTE_LOGS_DIR}"
            ),
        )

        with tempfile.TemporaryDirectory(prefix="asterism-harbor-stage-") as tmp:
            tmp_dir = Path(tmp)
            bundle_tar = tmp_dir / "headless.tar.gz"
            plugin_tar = tmp_dir / "harbor-plugin.tar.gz"
            _pack_directory(self._headless_bundle, bundle_tar)
            _pack_directory(self._harbor_plugin, plugin_tar)

            await environment.upload_file(bundle_tar, "/tmp/asterism-headless.tar.gz")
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
            f"cd {_REMOTE_HEADLESS} && npm install --omit=dev --no-audit --no-fund",
        ])
        await self.exec_as_root(environment, command=f"set -e; {setup_script}")

    async def run(
        self,
        instruction: str,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> None:
        if not self.model_name:
            raise ValueError("AsterismAgent requires --model / -m (for example openai/gpt-5).")

        config, model_expression = build_asterism_configuration(self.model_name, self._overrides)
        cwd_res = await self.exec_as_agent(environment, command="pwd")
        task_cwd = (cwd_res.stdout or "/app").strip().splitlines()[-1].strip() or "/app"

        trial_input = {
            "instruction": instruction,
            "cwd": task_cwd,
            "agent": self._role,
            "model": model_expression,
            "thinking": self._reasoning_effort,
            "creations": self._creations,
            "agentName": self.name(),
            "agentVersion": self.version(),
            "modelLabel": self.model_name,
            "trajectoryPath": f"{_REMOTE_LOGS_DIR}/trajectory.json",
            "metadataPath": f"{_REMOTE_LOGS_DIR}/trial-meta.json",
        }

        with tempfile.TemporaryDirectory(prefix="asterism-trial-cfg-") as tmp:
            tmp_dir = Path(tmp)
            cfg_file = tmp_dir / "configuration.json"
            in_file = tmp_dir / "input.json"
            cfg_file.write_text(json.dumps(config, indent=2), encoding="utf-8")
            in_file.write_text(json.dumps(trial_input, indent=2), encoding="utf-8")

            await self.exec_as_agent(
                environment,
                command=f"rm -rf {_REMOTE_DATA_DIR} && mkdir -p {_REMOTE_DATA_DIR} {_REMOTE_LOGS_DIR}",
            )
            await environment.upload_file(cfg_file, f"{_REMOTE_DATA_DIR}/configuration.json")
            await environment.upload_file(in_file, f"{_REMOTE_DATA_DIR}/input.json")

        plugin_flags = [f"--plugin {shlex.quote(_REMOTE_PLUGIN)}"]
        for idx in range(len(self._extra_plugins)):
            plugin_flags.append(f"--plugin {shlex.quote(f'{_REMOTE_EXTRA_PLUGINS}/{idx}')}")

        cmd = (
            f"node {shlex.quote(f'{_REMOTE_HEADLESS}/dist/main/headless.js')} "
            f"run asterism.harbor/trial "
            f"--data-dir {shlex.quote(_REMOTE_DATA_DIR)} "
            f"{' '.join(plugin_flags)} "
            f"--input-file {shlex.quote(f'{_REMOTE_DATA_DIR}/input.json')} "
            f"--no-user-skills "
            f"> {shlex.quote(f'{_REMOTE_LOGS_DIR}/headless-stdout.json')} "
            f"2> {shlex.quote(f'{_REMOTE_LOGS_DIR}/headless-stderr.log')}"
        )
        result = await self.exec_as_agent(environment, command=cmd)
        if result.return_code != 0:
            raise RuntimeError(f"Asterism headless trial exited with status {result.return_code}.")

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
