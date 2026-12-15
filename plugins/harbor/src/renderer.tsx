import { useEffect, useState } from "react";
import { defineRendererPlugin, cardRenderer, toolRenderer, useRendererCalls, useI18n, type SessionEntryProps } from "@asterism-app/sdk/renderer";
import { Button, Input, StatefulButton, Select, SelectTrigger, SelectValue, SelectContent, SelectItem, Field, FieldLabel } from "@asterism-app/sdk/ui";
import { card, Environment, View, Exec, Start, Stop, Read, Catalog, m } from "./contracts.ts";
import { encodeReport, modelName, defaults, factors, standard, summarize, type Options, type Report } from "./report.ts";
import styles from "./evaluation.module.css";

function Choice({ label, value, choices, pick }: { label: string; value: string; choices: [string, string][]; pick(value: string): void }) {
  return <Field><FieldLabel>{label}</FieldLabel><Select value={value} onValueChange={pick}>
    <SelectTrigger aria-label={label} className={styles.fill}><SelectValue /></SelectTrigger>
    <SelectContent>{choices.map(([key, name]) => <SelectItem key={key} value={key}>{name}</SelectItem>)}</SelectContent>
  </Select></Field>;
}

function Results({ run, open, back, stop }: { run: Report; open(id: string): void; back(): void; stop(): void }) {
  const i = useI18n(), [page, flip] = useState(0), [copied, copy] = useState(false);
  const summary = summarize(run), live = run.ended === null;
  const rows = [...run.rows].reverse(), elapsed = Math.floor(((run.ended ?? Date.now()) - run.started) / 1000);
  const seconds = `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, "0")}`;
  const [error, report] = useState("");
  return <>
    <div className={styles.line}><strong>{i.text(m[run.suite])}</strong><span>{i.text(m[run.phase])}</span></div>
    <div className={styles.muted}>{run.model} · {run.thinking ?? i.text(m.inherit)} · {seconds}</div>
    <div className={styles.line}><strong>{live ? run.task : summary.accuracy === null ? i.text(m.noScore) :
      `${i.text(m.accuracy)} ${(summary.accuracy * 100).toFixed(1)}%`}</strong><span>{rows.length} / {summary.total}</span></div>
    {live && <progress className={styles.fill} value={rows.length} max={summary.total} />}
    <div className={styles.stats}>{(["passed", "failed", "errors"] as const).map(key => <div key={key}>
      <small>{i.text(m[key])}</small><strong>{summary[key]}</strong></div>)}</div>
    {"reference" in summary && summary.reference && <div className={styles.muted}>
      {i.text(m.reference)} · {summary.reference.agent} · {summary.reference.model} · xhigh · 83.15%
    </div>}
    {run.detail && <div role="alert">{run.detail}</div>}
    <div className={styles.line}>{live ? <>
      <Button variant="outline" disabled={run.phase === "stopping"} onClick={stop}>{i.text(m.stop)}</Button>
      {run.session && <Button onClick={() => open(run.session!)}>{i.text(m.open)}</Button>}
    </> : <>
      <Button variant="outline" onClick={async () => {
        try { await navigator.clipboard.writeText(encodeReport(run)); copy(true); }
        catch (e) { report(String(e)); }
      }}>{i.text(copied ? m.copied : m.copy)}</Button>
      <Button onClick={back}>{i.text(m.back)}</Button>
    </>}</div>
    {error && <span role="alert">{error}</span>}
    <details><summary>{i.text(m.report)}</summary>
      <div className={styles.muted}>{run.host} · Harbor 0.28.0 · Docker · general / exec<br />{run.revision}<br />{run.directory}</div>
    </details>
    {rows.length > 0 && <strong>{i.text(m.trials)}</strong>}
    {rows.slice(page * 6, page * 6 + 6).map(row => <div key={row.trial} className={styles.line}>
      <div><strong>{row.task}</strong> · {row.error ?? (row.reason !== "completed" ? row.reason : null) ?? i.text(row.reward === 1 ? m.passed : row.reward === 0 ? m.failed : m.errors)}
        <div className={styles.muted}>{Math.round(row.seconds)}s · {i.text(m.commands)} {row.commands}{row.tokens !== null && ` · ${row.tokens.toLocaleString()} tokens`}</div></div>
      {row.session && <Button variant="ghost" size="sm" onClick={() => open(row.session!)}>{i.text(m.open)}</Button>}
    </div>)}
    {rows.length > 6 && <div className={styles.line}><Button variant="ghost" disabled={!page} onClick={() => flip(page-1)}>{i.text(m.previous)}</Button>
      <Button variant="ghost" disabled={(page+1)*6 >= rows.length} onClick={() => flip(page+1)}>{i.text(m.next)}</Button></div>}
  </>;
}

function Evaluation({ active, ready, open }: SessionEntryProps) {
  const calls = useRendererCalls(), i = useI18n();
  const [run, set] = useState<Report | null>(null), [review, confirm] = useState(false);
  const [pending, busy] = useState(false), [error, report] = useState("");
  const [catalog, update] = useState<{ models: { model: string; levels: string[] }[]; history: Pick<Report,"job"|"started"|"model"|"suite">[] }>();
  const [options, edit] = useState<Options>({ suite: "check", limits: defaults, model: "", thinking: null });
  const model = catalog?.models.find(entry => entry.model === options.model);
  const live = run?.ended === null, job = run?.job;
  useEffect(() => {
    if (!active || !ready || pending) return;
    const abort = new AbortController(), request = { signal: abort.signal };
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        if (!job) {
          const result = await calls.invoke(Catalog, null, request);
          if (abort.signal.aborted) return;
          update(result);
          edit(prev => prev.model ? prev : { ...prev, model: result.models[0]?.model ?? "" });
          if (result.active) set(await calls.invoke(Read, result.active, request));
        } else if (live) {
          const result = await calls.invoke(Read, job, request);
          if (abort.signal.aborted) return;
          set(result);
          if (result?.ended === null) timer = setTimeout(read, 1500);
        }
      } catch (e) { if (!abort.signal.aborted) report(String(e)); }
    }
    void read();
    return () => { abort.abort(); clearTimeout(timer); };
  }, [active, ready, pending, job, live, calls]);
  async function submit(action: () => Promise<unknown>) {
    busy(true); report("");
    try { await action(); } catch (e) { report(String(e)); } finally { busy(false); }
  }
  const start = () => submit(async () => { set(await calls.invoke(Start, options, {})); confirm(false); });
  return <section className={styles.panel}>
    {error && <span role="alert">{error}</span>}
    {run ? <Results key={run.job} run={run} open={open} back={() => set(null)} stop={() => submit(() => calls.invoke(Stop, run.job, {}))} /> : review ? <>
      <strong>{i.text(m.full)}</strong><div>{modelName(options.model)} · {options.thinking ?? i.text(m.inherit)}</div>
      <div>{i.text(m.budget)}</div>
      <div className={styles.line}><Button variant="outline" disabled={pending} onClick={() => confirm(false)}>{i.text(m.cancel)}</Button>
        <StatefulButton busy={pending} onClick={start}>{i.text(m.confirm)}</StatefulButton></div>
    </> : <>
      <Choice label={i.text(m.suite)} value={options.suite} choices={(["check","pilot","full"] as const).map(key => [key, i.text(m[key])])}
        pick={suite => edit({ ...options, suite: suite as Options["suite"], limits: suite === "check" ? defaults : standard })} />
      {catalog?.models.length ? <Choice label={i.text(m.model)} value={options.model} choices={catalog.models.map(entry => [entry.model, modelName(entry.model)])}
        pick={model => edit({ ...options, model, thinking: null })} /> : catalog && <span>{i.text(m.missing)}</span>}
      {!!model?.levels.length && <Choice label={i.text(m.thinking)} value={options.thinking ?? "default"}
        choices={[["default", i.text(m.inherit)], ...model.levels.map(level => [level,level] as [string,string])]}
        pick={level => edit({ ...options, thinking: level === "default" ? null : level })} />}
      {options.suite === "check" && <details><summary>{i.text(m.limits)}</summary>
        <div className={styles.stats}>{(["build", "agent", "verifier"] as const).map(key =>
          <label key={key}>{i.text(m[key])}<Input type="number" min={1} step={1} value={options.limits[key] || ""}
            onChange={e => edit({ ...options, limits: { ...options.limits, [key]: Number(e.target.value) } })} /></label>)}</div>
      </details>}
      <StatefulButton busy={pending} disabled={!ready || !model || !factors.safeParse(options.limits).success}
        onClick={() => options.suite === "full" ? confirm(true) : start()}>{i.text(options.suite === "full" ? m.review : m.start)}</StatefulButton>
      {!!catalog?.history.length && <Choice label={i.text(m.history)} value="" choices={catalog.history.map(entry => [entry.job,
        `${new Date(entry.started).toLocaleString()} · ${i.text(m[entry.suite])} · ${entry.model}`])} pick={id => submit(async () => set(await calls.invoke(Read, id, {})))} />}
    </>}
  </section>;
}

export default defineRendererPlugin({
  sessionEntries: [{ id: "evaluation", title: "Harbor", Body: Evaluation }],
  modules: [{ resources: [{ kind: Environment.kind, label: m.environment, icon: null, card }],
    cards: [cardRenderer(View, { ...card, Body: ({ data }) => <div className={styles.panel}>Docker<br />{data.trial}</div> })],
    tools: [toolRenderer(Exec, { label: m.exec, result: { bodyRenderer: ({ result }) => <pre>{result.data && `$? ${result.data.exitCode}\n${result.data.stdout}${result.data.stderr}`}</pre> } })],
  }],
});
