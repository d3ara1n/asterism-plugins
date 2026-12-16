import { useCallback, useEffect, useState } from "react";
import { FlaskConical } from "lucide-react";
import {
  defineRendererPlugin, useI18n, useRendererCalls, useRendererConfiguration,
  type PluginMainViewProps,
} from "@asterism-app/sdk/renderer";
import { Button } from "@asterism-app/sdk/ui";
import {
  CompareJobs, HarborSettings, InspectEnvironment, ListJobs, messages, ReadJob, StartJob, StopJob, UploadJob,
  type ActiveProcess, type JobComparison, type JobDetail, type JobSummary,
} from "./contracts.ts";
import styles from "./harbor.module.css";

function formatPct(value: number | null): string {
  return value === null ? "—" : `${(value * 100).toFixed(1)}%`;
}

function formatCost(value: number | null): string {
  return value === null ? "—" : `$${value.toFixed(4)}`;
}

function formatTokens(value: number | null): string {
  return value === null ? "—" : value.toLocaleString();
}

function HarborWorkbench({ active }: PluginMainViewProps) {
  const i18n = useI18n();
  const calls = useRendererCalls();
  const [tab, setTab] = useState<"jobs" | "launch" | "compare">("jobs");
  const [env, setEnv] = useState<{ harborAvailable: boolean; harborVersion: string | null; jobsDir: string; active: ActiveProcess | null } | null>(null);
  const [jobs, setJobs] = useState<JobSummary[]>([]);
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [detail, setDetail] = useState<JobDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Launch form state
  const [targetKind, setTargetKind] = useState<"dataset" | "task">("dataset");
  const [target, setTarget] = useState("terminal-bench/terminal-bench-2-1");
  const [environment, setEnvironment] = useState<"docker" | "modal" | "daytona" | "e2b">("docker");
  const [model, setModel] = useState("openai/gpt-5");
  const [thinking, setThinking] = useState<string>("");
  const [role, setRole] = useState("general");
  const [attempts, setAttempts] = useState(5);
  const [concurrency, setConcurrency] = useState(4);
  const [jobName, setJobName] = useState("");

  // Compare state
  const [baseline, setBaseline] = useState("");
  const [candidate, setCandidate] = useState("");
  const [comparison, setComparison] = useState<JobComparison | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [envInfo, list] = await Promise.all([
        calls.invoke(InspectEnvironment, null, {}),
        calls.invoke(ListJobs, null, {}),
      ]);
      setEnv(envInfo);
      setJobs(list);
      setError(null);
      if (selectedName && list.some(item => item.name === selectedName)) {
        setDetail(await calls.invoke(ReadJob, { name: selectedName }, {}));
      } else if (!selectedName && list[0]) {
        setSelectedName(list[0].name);
        setDetail(await calls.invoke(ReadJob, { name: list[0].name }, {}));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [calls, selectedName]);

  useEffect(() => {
    if (!active) return;
    void refresh();
  }, [active, refresh]);

  useEffect(() => {
    if (!active || !env?.active?.running) return;
    const timer = setInterval(() => { void refresh(); }, 2_000);
    return () => clearInterval(timer);
  }, [active, env?.active?.running, refresh]);

  const selectJob = async (name: string) => {
    setSelectedName(name);
    try {
      setDetail(await calls.invoke(ReadJob, { name }, {}));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const launchJob = async () => {
    try {
      setError(null);
      const proc = await calls.invoke(StartJob, {
        targetKind,
        target,
        environment,
        model,
        thinking: (thinking || null) as never,
        role,
        attempts,
        concurrency,
        ...(jobName.trim() ? { jobName: jobName.trim() } : {}),
        creations: [],
      }, {});
      setEnv(prev => (prev ? { ...prev, active: proc } : prev));
      setTab("jobs");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const stopJob = async () => {
    try {
      await calls.invoke(StopJob, null, {});
      void refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const uploadJob = async (name: string, isPublic: boolean) => {
    try {
      setError(null);
      const proc = await calls.invoke(UploadJob, { name, isPublic }, {});
      setEnv(prev => (prev ? { ...prev, active: proc } : prev));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const runCompare = async () => {
    if (!baseline || !candidate) return;
    try {
      setError(null);
      setComparison(await calls.invoke(CompareJobs, { baseline, candidate }, {}));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className={styles.page}>
      <div className={styles.header}>
        <div>
          <h2>{i18n.text(messages.viewTitle)}</h2>
          <div className={styles.muted}>
            {env
              ? env.harborAvailable
                ? `${env.harborVersion} · ${env.jobsDir}`
                : i18n.text(messages.cliMissing)
              : "..."}
          </div>
        </div>
        <div className={styles.tabs}>
          <Button variant={tab === "jobs" ? "default" : "outline"} size="sm" onClick={() => setTab("jobs")}>{i18n.text(messages.tabJobs)}</Button>
          <Button variant={tab === "launch" ? "default" : "outline"} size="sm" onClick={() => setTab("launch")}>{i18n.text(messages.tabLaunch)}</Button>
          <Button variant={tab === "compare" ? "default" : "outline"} size="sm" onClick={() => setTab("compare")}>{i18n.text(messages.tabCompare)}</Button>
          <Button variant="outline" size="sm" onClick={() => void refresh()}>{i18n.text(messages.refresh)}</Button>
        </div>
      </div>

      {error && <div className={styles.card}><span className={styles.badgeWarn}>{error}</span></div>}

      {env?.active && (
        <div className={styles.card}>
          <div className={styles.header}>
            <strong>{env.active.running ? i18n.text(messages.runningBanner) : `${env.active.label} (exit ${env.active.exitCode})`}</strong>
            {env.active.running && <Button variant="destructive" size="sm" onClick={() => void stopJob()}>{i18n.text(messages.stopJob)}</Button>}
          </div>
          <pre className={styles.terminal}>{env.active.output}</pre>
        </div>
      )}

      {tab === "jobs" && (
        <>
          {jobs.length === 0 ? (
            <div className={styles.card}><span className={styles.muted}>{i18n.text(messages.noJobs)}</span></div>
          ) : (
            <div className={styles.list}>
              {jobs.map(job => (
                <button
                  key={job.name}
                  type="button"
                  className={`${styles.row} ${job.name === selectedName ? styles.rowSelected : ""}`}
                  onClick={() => void selectJob(job.name)}
                >
                  <div>
                    <strong>{job.name}</strong>
                    <div className={styles.muted}>
                      {[job.dataset, job.model, job.environment].filter(Boolean).join(" · ")}
                    </div>
                  </div>
                  <div className={styles.actions}>
                    <span>{formatPct(job.accuracy)} ({job.passed}/{job.totalTrials})</span>
                    <span className={job.audit.ready ? styles.badgeOk : styles.badgeWarn}>
                      {job.audit.ready ? "OK" : `${job.audit.issues.length} issue(s)`}
                    </span>
                  </div>
                </button>
              ))}
            </div>
          )}

          {detail && (
            <div className={styles.card}>
              <div className={styles.header}>
                <div>
                  <strong>{detail.name}</strong>
                  <div className={styles.muted}>
                    {formatPct(detail.accuracy)} · {detail.passed} passed / {detail.failed} failed / {detail.errors} errors · Tokens: {formatTokens(detail.totalTokens)} · Cost: {formatCost(detail.totalCostUsd)}
                  </div>
                </div>
                <div className={styles.actions}>
                  <Button
                    size="sm"
                    disabled={!env?.harborAvailable || Boolean(env.active?.running)}
                    onClick={() => void uploadJob(detail.name, true)}
                  >
                    {i18n.text(messages.uploadPublic)}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={!env?.harborAvailable || Boolean(env.active?.running)}
                    onClick={() => void uploadJob(detail.name, false)}
                  >
                    {i18n.text(messages.uploadPrivate)}
                  </Button>
                </div>
              </div>

              <div className={detail.audit.ready ? styles.badgeOk : styles.badgeWarn}>
                {detail.audit.ready ? i18n.text(messages.auditReady) : i18n.text(messages.auditBlocked)}
              </div>
              {detail.audit.issues.length > 0 && (
                <ul>
                  {detail.audit.issues.map(issue => <li key={issue} className={styles.muted}>{issue}</li>)}
                </ul>
              )}

              <table className={styles.table}>
                <thead>
                  <tr>
                    <th>Task</th>
                    <th>Trial</th>
                    <th>Reward</th>
                    <th>Steps</th>
                    <th>Tokens</th>
                    <th>Cost</th>
                    <th>ATIF</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.trials.map(trial => (
                    <tr key={trial.trialName}>
                      <td>{trial.taskName}</td>
                      <td className={styles.muted}>{trial.trialName}</td>
                      <td>{trial.error ? trial.error : trial.reward === null ? "—" : trial.reward}</td>
                      <td>{trial.steps ?? "—"}</td>
                      <td>{trial.promptTokens !== null && trial.completionTokens !== null ? (trial.promptTokens + trial.completionTokens).toLocaleString() : "—"}</td>
                      <td>{formatCost(trial.costUsd)}</td>
                      <td>{trial.hasTrajectory ? "ATIF" : "Missing"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}

      {tab === "launch" && (
        <div className={styles.card}>
          <div className={styles.formGrid}>
            <label className={styles.field}>
              <span className={styles.label}>{i18n.text(messages.dataset)}</span>
              <div className={styles.actions}>
                <select className={styles.select} value={targetKind} onChange={e => setTargetKind(e.target.value as "dataset" | "task")}>
                  <option value="dataset">-d dataset</option>
                  <option value="task">-t task</option>
                </select>
                <input className={styles.input} style={{ flex: 1 }} value={target} onChange={e => setTarget(e.target.value)} />
              </div>
            </label>
            <label className={styles.field}>
              <span className={styles.label}>{i18n.text(messages.environment)}</span>
              <select className={styles.select} value={environment} onChange={e => setEnvironment(e.target.value as typeof environment)}>
                <option value="docker">docker (local)</option>
                <option value="modal">modal (cloud)</option>
                <option value="daytona">daytona (cloud)</option>
                <option value="e2b">e2b (cloud)</option>
              </select>
            </label>
            <label className={styles.field}>
              <span className={styles.label}>{i18n.text(messages.model)}</span>
              <input className={styles.input} value={model} onChange={e => setModel(e.target.value)} placeholder="openai/gpt-5" />
            </label>
            <label className={styles.field}>
              <span className={styles.label}>{i18n.text(messages.thinking)}</span>
              <select className={styles.select} value={thinking} onChange={e => setThinking(e.target.value)}>
                <option value="">Default</option>
                <option value="off">off</option>
                <option value="minimal">minimal</option>
                <option value="low">low</option>
                <option value="medium">medium</option>
                <option value="high">high</option>
                <option value="xhigh">xhigh</option>
                <option value="max">max</option>
              </select>
            </label>
            <label className={styles.field}>
              <span className={styles.label}>{i18n.text(messages.role)}</span>
              <input className={styles.input} value={role} onChange={e => setRole(e.target.value)} />
            </label>
            <label className={styles.field}>
              <span className={styles.label}>{i18n.text(messages.attempts)}</span>
              <input className={styles.input} type="number" min={1} max={20} value={attempts} onChange={e => setAttempts(Number(e.target.value) || 1)} />
            </label>
            <label className={styles.field}>
              <span className={styles.label}>{i18n.text(messages.concurrency)}</span>
              <input className={styles.input} type="number" min={1} max={64} value={concurrency} onChange={e => setConcurrency(Number(e.target.value) || 1)} />
            </label>
            <label className={styles.field}>
              <span className={styles.label}>{i18n.text(messages.jobName)}</span>
              <input className={styles.input} value={jobName} onChange={e => setJobName(e.target.value)} />
            </label>
          </div>
          <div className={styles.actions}>
            <Button disabled={!env?.harborAvailable || Boolean(env.active?.running)} onClick={() => void launchJob()}>
              {i18n.text(messages.startJob)}
            </Button>
          </div>
        </div>
      )}

      {tab === "compare" && (
        <div className={styles.card}>
          <div className={styles.formGrid}>
            <label className={styles.field}>
              <span className={styles.label}>{i18n.text(messages.baselineJob)}</span>
              <select className={styles.select} value={baseline} onChange={e => setBaseline(e.target.value)}>
                <option value="">Select baseline...</option>
                {jobs.map(job => <option key={job.name} value={job.name}>{job.name} ({formatPct(job.accuracy)})</option>)}
              </select>
            </label>
            <label className={styles.field}>
              <span className={styles.label}>{i18n.text(messages.candidateJob)}</span>
              <select className={styles.select} value={candidate} onChange={e => setCandidate(e.target.value)}>
                <option value="">Select candidate...</option>
                {jobs.map(job => <option key={job.name} value={job.name}>{job.name} ({formatPct(job.accuracy)})</option>)}
              </select>
            </label>
          </div>
          <div className={styles.actions}>
            <Button disabled={!baseline || !candidate} onClick={() => void runCompare()}>{i18n.text(messages.tabCompare)}</Button>
          </div>
          {comparison && (
            <>
              <div className={styles.muted}>
                Shared tasks: {comparison.sharedTasks} · Improved: +{comparison.improved} · Regressed: -{comparison.regressed} · Tied: {comparison.tied} · Accuracy delta: {comparison.accuracyDelta === null ? "—" : `${(comparison.accuracyDelta * 100).toFixed(2)}pp`} · Cost delta: {formatCost(comparison.costDeltaUsd)}
              </div>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th>Task</th>
                    <th>Baseline</th>
                    <th>Candidate</th>
                    <th>Outcome</th>
                  </tr>
                </thead>
                <tbody>
                  {comparison.tasks.map(row => (
                    <tr key={row.taskName}>
                      <td>{row.taskName}</td>
                      <td>{formatPct(row.baselineRate)} ({row.baselineTrials})</td>
                      <td>{formatPct(row.candidateRate)} ({row.candidateTrials})</td>
                      <td>{row.outcome}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function HarborSettingsPage() {
  const i18n = useI18n();
  const config = useRendererConfiguration(HarborSettings);
  const [harborCommand, setHarborCommand] = useState(config.value.harborCommand);
  const [jobsDir, setJobsDir] = useState(config.value.jobsDir);
  const [headlessBundlePath, setHeadlessBundlePath] = useState(config.value.headlessBundlePath);
  const [configPath, setConfigPath] = useState(config.value.configPath);
  const [builtinConfigPath, setBuiltinConfigPath] = useState(config.value.builtinConfigPath);
  const [extraPlugins, setExtraPlugins] = useState(config.value.extraPlugins.join("\n"));
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    setHarborCommand(config.value.harborCommand);
    setJobsDir(config.value.jobsDir);
    setHeadlessBundlePath(config.value.headlessBundlePath);
    setConfigPath(config.value.configPath);
    setBuiltinConfigPath(config.value.builtinConfigPath);
    setExtraPlugins(config.value.extraPlugins.join("\n"));
  }, [config.value]);

  const save = async () => {
    setSaved(false);
    await config.save({
      harborCommand: harborCommand.trim() || "harbor",
      jobsDir: jobsDir.trim(),
      headlessBundlePath: headlessBundlePath.trim(),
      configPath: configPath.trim(),
      builtinConfigPath: builtinConfigPath.trim(),
      extraPlugins: extraPlugins.split(/\r?\n/u).map(s => s.trim()).filter(Boolean),
    });
    setSaved(true);
  };

  return (
    <div className={styles.page}>
      <div className={styles.card}>
        <label className={styles.field}>
          <span className={styles.label}>{i18n.text(messages.harborCli)}</span>
          <input className={styles.input} value={harborCommand} onChange={e => setHarborCommand(e.target.value)} />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>{i18n.text(messages.jobsDir)}</span>
          <input className={styles.input} value={jobsDir} onChange={e => setJobsDir(e.target.value)} placeholder="~/.harbor/jobs" />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>{i18n.text(messages.headlessBundle)}</span>
          <input className={styles.input} value={headlessBundlePath} onChange={e => setHeadlessBundlePath(e.target.value)} placeholder="/path/to/asterism-plugins/dist/harbor/headless.tgz" />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>{i18n.text(messages.configPath)}</span>
          <input className={styles.input} value={configPath} onChange={e => setConfigPath(e.target.value)} placeholder="/path/to/configuration.json" />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>{i18n.text(messages.builtinConfigPath)}</span>
          <input className={styles.input} value={builtinConfigPath} onChange={e => setBuiltinConfigPath(e.target.value)} placeholder="/path/to/builtin.json" />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>{i18n.text(messages.extraPlugins)}</span>
          <textarea className={styles.textarea} value={extraPlugins} onChange={e => setExtraPlugins(e.target.value)} />
        </label>
        <div className={styles.actions}>
          <Button disabled={!config.ready} onClick={() => void save()}>{i18n.text(messages.save)}</Button>
          {saved && <span className={styles.badgeOk}>{i18n.text(messages.saved)}</span>}
        </div>
      </div>
    </div>
  );
}

export default defineRendererPlugin({
  mainViews: [{ id: "workbench", title: messages.viewTitle, icon: FlaskConical, Body: HarborWorkbench }],
  settings: [{ id: "harbor", title: messages.settingsTitle, summary: messages.settingsSummary, icon: FlaskConical, Body: HarborSettingsPage }],
});
