import { useEffect, useState } from "react";
import { Download, RotateCcw, Trash2, X } from "lucide-react";
import {
  useI18n,
  useRendererCalls,
  useRendererConfiguration,
  useRendererEvents,
} from "@asterism-app/sdk/renderer";
import {
  BrowserSettingsConfig,
  CancelInstallChromium,
  ClearBrowserProfile,
  GetEngineStatus,
  InstallChromium,
  RemoveManagedChromium,
  EngineStatusChanged,
  type BrowserSettings,
  type EngineStatus,
} from "./contract.ts";
import { messages } from "./messages.ts";
import { formatBytes } from "./url.ts";
import styles from "./renderer.module.css";

export function BrowserSettingsPage() {
  const i18n = useI18n();
  const calls = useRendererCalls();
  const events = useRendererEvents();
  const config = useRendererConfiguration(BrowserSettingsConfig);

  const [draft, setDraft] = useState<BrowserSettings>(config.value);
  const [engine, setEngine] = useState<EngineStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [savedFlag, setSavedFlag] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setDraft(config.value);
  }, [config.value]);

  useEffect(() => {
    let active = true;
    const sub = events.subscribe(EngineStatusChanged, { delivery: "latest" }, event => {
      if (active) setEngine(event.data);
    });
    void calls.invoke(GetEngineStatus, {}, {}).then(status => {
      if (active) setEngine(status);
    }).catch(err => {
      if (active) setError(err instanceof Error ? err.message : String(err));
    });
    return () => {
      active = false;
      sub.close();
    };
  }, [calls, events]);

  const runAction = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setSavedFlag(false);
    try {
      await work();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSave = () => {
    void runAction(async () => {
      await config.save({
        ...draft,
        executablePath: draft.executablePath.trim(),
        downloadMirror: draft.downloadMirror.trim(),
        defaultViewport: {
          width: Math.max(200, Math.min(3840, Math.round(draft.defaultViewport.width || 1280))),
          height: Math.max(160, Math.min(2160, Math.round(draft.defaultViewport.height || 720))),
        },
      });
      const updated = await calls.invoke(GetEngineStatus, {}, {});
      setEngine(updated);
      setSavedFlag(true);
    });
  };

  const handleReset = () => {
    void runAction(async () => {
      await config.reset();
      const updated = await calls.invoke(GetEngineStatus, {}, {});
      setEngine(updated);
    });
  };

  const handleInstall = () => {
    void runAction(async () => {
      await calls.invoke(InstallChromium, draft.downloadMirror.trim() ? { mirror: draft.downloadMirror.trim() } : {}, {});
      const updated = await calls.invoke(GetEngineStatus, {}, {});
      setEngine(updated);
    });
  };

  const handleCancelInstall = () => {
    void runAction(async () => {
      await calls.invoke(CancelInstallChromium, {}, {});
    });
  };

  const handleRemoveManaged = () => {
    void runAction(async () => {
      const updated = await calls.invoke(RemoveManagedChromium, {}, {});
      setEngine(updated);
    });
  };

  const handleClearProfile = () => {
    void runAction(async () => {
      const updated = await calls.invoke(ClearBrowserProfile, {}, {});
      setEngine(updated);
      setConfirmClear(false);
    });
  };

  const downloading = engine?.install.status === "downloading";
  const progressPct = engine?.install.progress !== null && engine?.install.progress !== undefined
    ? Math.round(engine.install.progress * 100)
    : null;

  return (
    <div className={styles.settings}>
      <section className={styles.section}>
        <h3 className={styles.sectionTitle}>{i18n.formatMessage(messages["settings.engineTitle"])}</h3>
        <p className={styles.hint}>
          {engine
            ? engine.managedInstalled
              ? i18n.formatMessage(messages["settings.engineManagedReady"])
              : i18n.formatMessage(messages["settings.engineManagedMissing"])
            : "..."}
        </p>
        {engine && (
          <p className={styles.kv}>
            {engine.activeSource === "none"
              ? i18n.formatMessage(messages["settings.engineNone"])
              : `${i18n.formatMessage(messages["settings.engineActiveSource"], { source: engine.activeSource })} (${engine.activePath})`}
          </p>
        )}

        {downloading && (
          <>
            <div className={styles.progressTrack}>
              <div className={styles.progressFill} style={{ width: `${progressPct ?? 15}%` }} />
            </div>
            <p className={styles.kv}>
              {engine?.install.message || i18n.formatMessage(messages["settings.downloading"])}
              {progressPct !== null ? ` (${progressPct}%)` : ""}
            </p>
          </>
        )}

        {engine?.install.error && (
          <p className={styles.errorBar}>{engine.install.error}</p>
        )}

        <div className={styles.row}>
          {downloading ? (
            <button type="button" className={styles.btn} onClick={handleCancelInstall}>
              <X size={13} />
              {i18n.formatMessage(messages["settings.cancelInstall"])}
            </button>
          ) : (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnPrimary}`}
              disabled={busy}
              onClick={handleInstall}
            >
              <Download size={13} />
              {i18n.formatMessage(engine?.managedInstalled ? messages["settings.reinstall"] : messages["settings.install"])}
            </button>
          )}

          {engine?.managedInstalled && !downloading && (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnDanger}`}
              disabled={busy}
              onClick={handleRemoveManaged}
            >
              <Trash2 size={13} />
              {i18n.formatMessage(messages["settings.removeManaged"])}
            </button>
          )}
        </div>

        <div className={styles.field}>
          <label className={styles.label} htmlFor="browser-mirror">
            {i18n.formatMessage(messages["settings.mirror"])}
          </label>
          <input
            id="browser-mirror"
            className={styles.input}
            value={draft.downloadMirror}
            spellCheck={false}
            placeholder="https://npmmirror.com/mirrors/playwright"
            onChange={e => setDraft(prev => ({ ...prev, downloadMirror: e.target.value }))}
          />
          <p className={styles.hint}>{i18n.formatMessage(messages["settings.mirrorHint"])}</p>
        </div>

        <div className={styles.field}>
          <label className={styles.label} htmlFor="browser-exec">
            {i18n.formatMessage(messages["settings.executablePath"])}
          </label>
          <input
            id="browser-exec"
            className={styles.input}
            value={draft.executablePath}
            spellCheck={false}
            placeholder={engine?.systemDetectedPath ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"}
            onChange={e => setDraft(prev => ({ ...prev, executablePath: e.target.value }))}
          />
          <p className={styles.hint}>{i18n.formatMessage(messages["settings.executableHint"])}</p>
        </div>

        <label className={styles.checkboxRow}>
          <input
            type="checkbox"
            checked={draft.useSystemChromeFallback}
            onChange={e => setDraft(prev => ({ ...prev, useSystemChromeFallback: e.target.checked }))}
          />
          <span>{i18n.formatMessage(messages["settings.systemFallback"])}</span>
        </label>

        <label className={styles.checkboxRow}>
          <input
            type="checkbox"
            checked={draft.headless}
            onChange={e => setDraft(prev => ({ ...prev, headless: e.target.checked }))}
          />
          <span>{i18n.formatMessage(messages["settings.headless"])}</span>
        </label>
      </section>

      <section className={styles.section}>
        <h3 className={styles.sectionTitle}>{i18n.formatMessage(messages["settings.viewportTitle"])}</h3>
        <div className={styles.grid2}>
          <div className={styles.field}>
            <label className={styles.label} htmlFor="browser-vw">{i18n.formatMessage(messages["settings.width"])}</label>
            <input
              id="browser-vw"
              type="number"
              min={200}
              max={3840}
              className={styles.input}
              value={draft.defaultViewport.width}
              onChange={e => setDraft(prev => ({
                ...prev,
                defaultViewport: { ...prev.defaultViewport, width: Number(e.target.value) || 1280 },
              }))}
            />
          </div>
          <div className={styles.field}>
            <label className={styles.label} htmlFor="browser-vh">{i18n.formatMessage(messages["settings.height"])}</label>
            <input
              id="browser-vh"
              type="number"
              min={160}
              max={2160}
              className={styles.input}
              value={draft.defaultViewport.height}
              onChange={e => setDraft(prev => ({
                ...prev,
                defaultViewport: { ...prev.defaultViewport, height: Number(e.target.value) || 720 },
              }))}
            />
          </div>
        </div>
      </section>

      <section className={styles.section}>
        <h3 className={styles.sectionTitle}>{i18n.formatMessage(messages["settings.profileTitle"])}</h3>
        <p className={styles.hint}>{i18n.formatMessage(messages["settings.profileHint"])}</p>
        {engine && (
          <>
            <p className={styles.kv}>{engine.profileDir}</p>
            <p className={styles.hint}>
              {i18n.formatMessage(messages["settings.profileStats"], {
                leases: engine.activeLeases,
                size: formatBytes(engine.profileSizeBytes),
              })}
            </p>
          </>
        )}
        <div className={styles.row}>
          {confirmClear ? (
            <>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnDanger}`}
                disabled={busy}
                onClick={handleClearProfile}
              >
                <Trash2 size={13} />
                {i18n.formatMessage(messages["settings.clearProfileConfirm"])}
              </button>
              <button
                type="button"
                className={styles.btn}
                disabled={busy}
                onClick={() => setConfirmClear(false)}
              >
                {i18n.formatMessage(messages["creation.cancel"])}
              </button>
            </>
          ) : (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnDanger}`}
              disabled={busy}
              onClick={() => setConfirmClear(true)}
            >
              <Trash2 size={13} />
              {i18n.formatMessage(messages["settings.clearProfile"])}
            </button>
          )}
        </div>
      </section>

      {error && <div className={styles.errorBar}>{error}</div>}

      <div className={styles.row}>
        <button
          type="button"
          className={`${styles.btn} ${styles.btnPrimary}`}
          disabled={!config.ready || busy}
          onClick={handleSave}
        >
          {i18n.formatMessage(messages["settings.save"])}
        </button>
        <button
          type="button"
          className={styles.btn}
          disabled={!config.ready || busy}
          onClick={handleReset}
        >
          <RotateCcw size={13} />
          {i18n.formatMessage(messages["settings.reset"])}
        </button>
        {savedFlag && <span className={styles.hint}>{i18n.formatMessage(messages["settings.saved"])}</span>}
      </div>
    </div>
  );
}
