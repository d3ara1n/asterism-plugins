import { useEffect, useId, useState } from "react";
import { Download, RotateCcw, Trash2, X } from "lucide-react";
import {
  useI18n,
  useRendererCalls,
  useRendererConfiguration,
  useRendererEvents,
} from "@asterism-app/sdk/renderer";
import {
  Alert,
  AlertDescription,
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  Input,
  Item,
  ItemContent,
  NumberInput,
  Progress,
  SettingsGroup,
  SettingsRow,
  SettingsSection,
  Spinner,
  StatefulButton,
  StatusBadge,
  Switch,
} from "@asterism-app/sdk/ui";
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

export function BrowserSettingsPage() {
  const i18n = useI18n();
  const id = useId();
  const calls = useRendererCalls();
  const events = useRendererEvents();
  const config = useRendererConfiguration(BrowserSettingsConfig);

  const [draft, setDraft] = useState<BrowserSettings>(config.value);
  const [engine, setEngine] = useState<EngineStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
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
    try {
      await work();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const dirty = JSON.stringify(draft) !== JSON.stringify(config.value);

  const handleSave = () => {
    setSaving(true);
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
    }).finally(() => setSaving(false));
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
    <div className="flex flex-col gap-6 pb-6">
      <SettingsSection
        title={i18n.formatMessage(messages["settings.engineTitle"])}
        action={
          <div className="flex items-center gap-2">
            {downloading ? (
              <Button type="button" variant="outline" size="sm" onClick={handleCancelInstall}>
                <X />
                {i18n.formatMessage(messages["settings.cancelInstall"])}
              </Button>
            ) : (
              <StatefulButton type="button" size="sm" busy={busy && !saving} onClick={handleInstall}>
                <Download />
                {i18n.formatMessage(engine?.managedInstalled ? messages["settings.reinstall"] : messages["settings.install"])}
              </StatefulButton>
            )}
            {engine?.managedInstalled && !downloading && (
              <Button type="button" variant="destructive" size="sm" disabled={busy} onClick={handleRemoveManaged}>
                <Trash2 />
                {i18n.formatMessage(messages["settings.removeManaged"])}
              </Button>
            )}
          </div>
        }
      >
        <SettingsGroup>
          <SettingsRow
            label={
              engine ? (
                <span className="flex flex-wrap items-center gap-2">
                  <StatusBadge tone={downloading ? "progress" : engine.activeSource === "none" ? "warning" : "success"}>
                    {engine.managedInstalled
                      ? i18n.formatMessage(messages["settings.engineManagedReady"])
                      : i18n.formatMessage(messages["settings.engineManagedMissing"])}
                  </StatusBadge>
                </span>
              ) : (
                <span className="type-caption flex items-center gap-2"><Spinner /></span>
              )
            }
            hint={
              engine && (
                <span className="font-mono text-xs break-all">
                  {engine.activeSource === "none"
                    ? i18n.formatMessage(messages["settings.engineNone"])
                    : `${i18n.formatMessage(messages["settings.engineActiveSource"], { source: engine.activeSource })} (${engine.activePath})`}
                </span>
              )
            }
          >
            {null}
          </SettingsRow>

          {downloading && (
            <Item>
              <ItemContent className="gap-2">
                <Progress value={progressPct ?? 15} />
                <p className="type-caption font-mono tabular-nums">
                  {engine?.install.message || i18n.formatMessage(messages["settings.downloading"])}
                  {progressPct !== null ? ` (${progressPct}%)` : ""}
                </p>
              </ItemContent>
            </Item>
          )}

          <Item>
            <ItemContent>
              <FieldGroup className="gap-4">
                <Field>
                  <FieldLabel htmlFor={`${id}-mirror`}>{i18n.formatMessage(messages["settings.mirror"])}</FieldLabel>
                  <Input
                    id={`${id}-mirror`}
                    value={draft.downloadMirror}
                    spellCheck={false}
                    placeholder="https://npmmirror.com/mirrors/playwright"
                    onChange={e => setDraft(prev => ({ ...prev, downloadMirror: e.target.value }))}
                  />
                  <FieldDescription>{i18n.formatMessage(messages["settings.mirrorHint"])}</FieldDescription>
                </Field>
                <Field>
                  <FieldLabel htmlFor={`${id}-exec`}>{i18n.formatMessage(messages["settings.executablePath"])}</FieldLabel>
                  <Input
                    id={`${id}-exec`}
                    value={draft.executablePath}
                    spellCheck={false}
                    placeholder={engine?.systemDetectedPath ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"}
                    onChange={e => setDraft(prev => ({ ...prev, executablePath: e.target.value }))}
                  />
                  <FieldDescription>{i18n.formatMessage(messages["settings.executableHint"])}</FieldDescription>
                </Field>
              </FieldGroup>
            </ItemContent>
          </Item>

          <SettingsRow label={i18n.formatMessage(messages["settings.systemFallback"])}>
            <Switch
              checked={draft.useSystemChromeFallback}
              aria-label={i18n.formatMessage(messages["settings.systemFallback"])}
              onCheckedChange={checked => setDraft(prev => ({ ...prev, useSystemChromeFallback: checked }))}
            />
          </SettingsRow>

          <SettingsRow label={i18n.formatMessage(messages["settings.headless"])}>
            <Switch
              checked={draft.headless}
              aria-label={i18n.formatMessage(messages["settings.headless"])}
              onCheckedChange={checked => setDraft(prev => ({ ...prev, headless: checked }))}
            />
          </SettingsRow>
        </SettingsGroup>

        {engine?.install.error && (
          <Alert variant="destructive" className="mt-3">
            <AlertDescription>{engine.install.error}</AlertDescription>
          </Alert>
        )}
      </SettingsSection>

      <SettingsSection title={i18n.formatMessage(messages["settings.viewportTitle"])}>
        <SettingsGroup>
          <SettingsRow label={i18n.formatMessage(messages["settings.width"])}>
            <NumberInput
              value={draft.defaultViewport.width}
              defaultValue={1280}
              min={200}
              max={3840}
              step={10}
              precision={0}
              unit="px"
              locale={i18n.locale}
              label={i18n.formatMessage(messages["settings.width"])}
              resetLabel={i18n.formatMessage(messages["settings.reset"])}
              onValueChange={value => setDraft(prev => ({
                ...prev,
                defaultViewport: { ...prev.defaultViewport, width: value ?? 1280 },
              }))}
            />
          </SettingsRow>
          <SettingsRow label={i18n.formatMessage(messages["settings.height"])}>
            <NumberInput
              value={draft.defaultViewport.height}
              defaultValue={720}
              min={160}
              max={2160}
              step={10}
              precision={0}
              unit="px"
              locale={i18n.locale}
              label={i18n.formatMessage(messages["settings.height"])}
              resetLabel={i18n.formatMessage(messages["settings.reset"])}
              onValueChange={value => setDraft(prev => ({
                ...prev,
                defaultViewport: { ...prev.defaultViewport, height: value ?? 720 },
              }))}
            />
          </SettingsRow>
        </SettingsGroup>
      </SettingsSection>

      <SettingsSection
        title={i18n.formatMessage(messages["settings.profileTitle"])}
        hint={i18n.formatMessage(messages["settings.profileHint"])}
      >
        <SettingsGroup>
          <SettingsRow
            label={
              engine ? (
                <span className="font-mono text-xs font-normal break-all">{engine.profileDir}</span>
              ) : (
                <span className="type-caption flex items-center gap-2"><Spinner /></span>
              )
            }
            hint={
              engine && i18n.formatMessage(messages["settings.profileStats"], {
                leases: engine.activeLeases,
                size: formatBytes(engine.profileSizeBytes),
              })
            }
          >
            <Button type="button" variant="destructive" size="sm" disabled={busy} onClick={() => setConfirmClear(true)}>
              <Trash2 />
              {i18n.formatMessage(messages["settings.clearProfile"])}
            </Button>
          </SettingsRow>
        </SettingsGroup>

        <AlertDialog open={confirmClear} onOpenChange={open => { if (!open && !busy) setConfirmClear(false); }}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{i18n.formatMessage(messages["settings.clearProfile"])}</AlertDialogTitle>
              <AlertDialogDescription>{i18n.formatMessage(messages["settings.profileHint"])}</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={busy}>{i18n.formatMessage(messages["creation.cancel"])}</AlertDialogCancel>
              <AlertDialogAction variant="destructive" disabled={busy} onClick={event => { event.preventDefault(); handleClearProfile(); }}>
                {i18n.formatMessage(messages["settings.clearProfileConfirm"])}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </SettingsSection>

      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <StatefulButton
          type="button"
          size="sm"
          busy={saving}
          showSuccess
          failed={error !== null}
          interrupt={dirty}
          disabled={!config.ready || busy || !dirty}
          successLabel={i18n.formatMessage(messages["settings.saved"])}
          onClick={handleSave}
        >
          {i18n.formatMessage(messages["settings.save"])}
        </StatefulButton>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={!config.ready || busy}
          onClick={handleReset}
        >
          <RotateCcw />
          {i18n.formatMessage(messages["settings.reset"])}
        </Button>
      </div>
    </div>
  );
}
