import "./styles.css";
import { useEffect, useId, useState } from "react";
import { BookOpen, Clock, Code, Compass, Eye, Globe, MousePointerClick, Network, Terminal } from "lucide-react";
import {
  cardRenderer,
  creationEntry,
  defineRendererPlugin,
  toolRenderer,
  useI18n,
  useRendererObject,
  type CreationInputProps,
  type ToolRenderProps,
} from "@asterism-app/sdk/renderer";
import {
  CreationForm,
  EmptyState,
  Field,
  FieldLabel,
  HeaderExcerpt,
  Input,
  ToolHeader,
  ToolResourceSubject,
  ToolScrollArea,
} from "@asterism-app/sdk/ui";
import type { z } from "zod";
import {
  BrowserAct,
  BrowserEval,
  BrowserNavigate,
  BrowserRead,
  BrowserResource,
  BrowserSee,
  BrowserView,
  BrowserWait,
  CreateBrowser,
  browserCard,
} from "./contract.ts";
import { BrowserCard, BrowserConsolePanel, BrowserHeader, BrowserNetworkPanel } from "./BrowserCard.tsx";
import { BrowserSettingsPage } from "./BrowserSettings.tsx";
import { messages } from "./messages.ts";

function BrowserCreation({
  initialInput,
  busy,
  resolve,
  cancel,
}: CreationInputProps<{ title?: string; url?: string; width?: number; height?: number }>) {
  const i18n = useI18n();
  const id = useId();
  const [title, setTitle] = useState(initialInput?.title ?? "");
  const [url, setUrl] = useState(initialInput?.url ?? "");

  return (
    <CreationForm
      busy={busy}
      submitLabel={messages["creation.create"]}
      onCancel={cancel}
      onSubmit={() => resolve({
        ...(title.trim() ? { title: title.trim() } : {}),
        ...(url.trim() ? { url: url.trim() } : {}),
      })}
    >
      <Field>
        <FieldLabel htmlFor={`${id}-url`}>{i18n.formatMessage(messages["creation.url"])}</FieldLabel>
        <Input
          id={`${id}-url`}
          autoFocus
          spellCheck={false}
          value={url}
          placeholder={i18n.formatMessage(messages["creation.urlPlaceholder"])}
          onChange={e => setUrl(e.target.value)}
        />
      </Field>
      <Field>
        <FieldLabel htmlFor={`${id}-title`}>{i18n.formatMessage(messages["creation.title"])}</FieldLabel>
        <Input
          id={`${id}-title`}
          maxLength={160}
          value={title}
          placeholder={i18n.formatMessage(messages["creation.titlePlaceholder"])}
          onChange={e => setTitle(e.target.value)}
        />
      </Field>
    </CreationForm>
  );
}

function makeToolHeader(labelKey: keyof typeof messages, summaryOf?: (props: ToolRenderProps) => string | undefined) {
  return function Header(props: ToolRenderProps) {
    const i18n = useI18n();
    const summary = summaryOf?.(props);
    return (
      <ToolHeader
        label={i18n.formatMessage(messages[labelKey])}
        subject={props.invocation.resource ? <ToolResourceSubject resource={props.invocation.resource} /> : undefined}
        summary={summary ? <HeaderExcerpt text={summary} font="mono" /> : undefined}
      />
    );
  };
}

function ReadBody({ result }: ToolRenderProps<z.infer<typeof BrowserRead.schema>>) {
  const data = result?.data;
  if (!data) return null;
  return (
    <div className="flex flex-col gap-2">
      <div className="type-caption flex flex-wrap gap-3">
        <span>{data.source}</span>
        <span className="type-code">{data.url}</span>
        <span className="tabular-nums">{data.viewport.width}×{data.viewport.height} ({data.viewportMode})</span>
        {data.totalCount !== undefined && <span className="tabular-nums">{data.totalCount} entries</span>}
      </div>
      <ToolScrollArea label="Page content">
        <pre className="type-code m-0 whitespace-pre-wrap break-words text-xs">{data.content || "(empty)"}</pre>
      </ToolScrollArea>
    </div>
  );
}

function SeeBody({ result }: ToolRenderProps<z.infer<typeof BrowserSee.schema>>) {
  const i18n = useI18n();
  const object = useRendererObject();
  const data = result?.data;
  const imageId = data?.image["$asterism.content"];
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!imageId) return;
    let active = true;
    let url: string | null = null;
    setBlobUrl(null);
    setFailed(false);
    void object.content.read({ "$asterism.content": imageId }).then(bytes => {
      if (!active) return;
      url = URL.createObjectURL(new Blob([Uint8Array.from(bytes).buffer], { type: "image/png" }));
      setBlobUrl(url);
    }).catch(() => {
      if (active) setFailed(true);
    });
    return () => {
      active = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [imageId, object.content]);

  if (!data) return null;
  return (
    <div className="flex flex-col gap-2">
      <div className="overflow-hidden rounded-md border bg-card-shell">
        {blobUrl ? (
          <img
            src={blobUrl}
            alt={`Browser ${data.viewport.width}×${data.viewport.height}`}
            className="block h-auto w-full"
            onError={() => setFailed(true)}
          />
        ) : (
          <EmptyState
            className="py-6"
            icon={<Eye />}
            label={failed ? i18n.formatMessage(messages["tool.imageUnavailable"]) : "…"}
          />
        )}
      </div>
      <div className="type-caption flex flex-wrap gap-3">
        <span className="type-code">{data.url}</span>
        <span className="tabular-nums">{data.viewport.width}×{data.viewport.height} ({data.viewportMode})</span>
        {data.target && <span className="type-code">{data.target}</span>}
      </div>
    </div>
  );
}

function NavigateBody({ result }: ToolRenderProps<z.infer<typeof BrowserNavigate.schema>>) {
  const data = result?.data;
  if (!data) return null;
  return (
    <div className="type-caption flex flex-wrap gap-3">
      <span>{data.action}</span>
      <span className="type-code">{data.url}</span>
      {data.status !== null && <span className="tabular-nums">HTTP {data.status}</span>}
      <span className="tabular-nums">{data.viewport.width}×{data.viewport.height} ({data.viewportMode})</span>
      {data.colorScheme !== "no-preference" && <span>{data.colorScheme}</span>}
    </div>
  );
}

function ActBody({ result }: ToolRenderProps<z.infer<typeof BrowserAct.schema>>) {
  const data = result?.data;
  if (!data) return null;
  return (
    <div className="flex flex-col gap-2">
      <div className="type-caption flex flex-wrap gap-3">
        <span>{data.action}</span>
        <span className="type-code">{data.url}</span>
        {data.dialog && <span>Dialog: {data.dialog}</span>}
      </div>
      {(data.newConsoleErrors.length > 0 || data.newNetworkErrors.length > 0) && (
        <pre className="type-code m-0 whitespace-pre-wrap break-words text-xs text-destructive">
          {[...data.newConsoleErrors, ...data.newNetworkErrors].join("\n")}
        </pre>
      )}
    </div>
  );
}

function WaitBody({ result }: ToolRenderProps<z.infer<typeof BrowserWait.schema>>) {
  const data = result?.data;
  if (!data) return null;
  return (
    <div className="type-caption flex flex-wrap gap-3">
      <span>{data.matched}</span>
      <span className="tabular-nums">{(data.elapsedMs / 1000).toFixed(1)}s</span>
      <span className="type-code">{data.url}</span>
    </div>
  );
}

function EvalBody({ result }: ToolRenderProps<z.infer<typeof BrowserEval.schema>>) {
  const data = result?.data;
  if (!data) return null;
  return (
    <ToolScrollArea label="Script output">
      <pre className="type-code m-0 whitespace-pre-wrap break-words text-xs">{data.value}</pre>
    </ToolScrollArea>
  );
}

const navHeader = makeToolHeader("tool.navigate", ({ args }) => {
  if (args && typeof args === "object" && !Array.isArray(args)) {
    const rec = args as Record<string, unknown>;
    if (typeof rec.url === "string") return rec.url;
    if (rec.viewport === null) return "resize auto";
    if (rec.viewport && typeof rec.viewport === "object" && !Array.isArray(rec.viewport)) {
      const vp = rec.viewport as Record<string, unknown>;
      if (typeof vp.preset === "string") return `resize ${vp.preset}`;
      if (typeof vp.width === "number" && typeof vp.height === "number") return `resize ${vp.width}×${vp.height}`;
    }
    if (typeof rec.action === "string") {
      return rec.ignoreCache === true ? `${rec.action} (no cache)` : rec.action;
    }
    if (typeof rec.colorScheme === "string") return `theme ${rec.colorScheme}`;
  }
  return undefined;
});

const actHeader = makeToolHeader("tool.act", ({ args }) => {
  if (args && typeof args === "object" && !Array.isArray(args)) {
    const rec = args as Record<string, unknown>;
    const action = typeof rec.action === "string" ? rec.action : "";
    const target = typeof rec.ref === "string"
      ? rec.ref
      : typeof rec.selector === "string"
        ? rec.selector
        : typeof rec.key === "string"
          ? rec.key
          : "";
    return [action, target].filter(Boolean).join(" ") || undefined;
  }
  return undefined;
});

const evalHeader = makeToolHeader("tool.eval", ({ args }) => {
  if (args && typeof args === "object" && !Array.isArray(args) && typeof (args as Record<string, unknown>).expression === "string") {
    return (args as Record<string, unknown>).expression as string;
  }
  return undefined;
});

const readHeader = makeToolHeader("tool.read", ({ target }) => {
  if (!target || typeof target !== "object" || Array.isArray(target)) return "snapshot";
  const rec = target as Record<string, unknown>;
  const source = typeof rec.source === "string" ? rec.source : "snapshot";
  if (source === "network" && typeof rec.requestId === "number") return `network #${rec.requestId}`;
  const scope = typeof rec.ref === "string" ? rec.ref : typeof rec.selector === "string" ? rec.selector : "";
  const qualifiers = [
    scope,
    rec.onlyErrors === true ? "errors" : "",
    typeof rec.filter === "string" ? rec.filter : "",
  ].filter(Boolean).join(" ");
  return qualifiers ? `${source} ${qualifiers}` : source;
});

const seeHeader = makeToolHeader("tool.see", ({ target }) => {
  if (!target || typeof target !== "object" || Array.isArray(target)) return "viewport";
  const rec = target as Record<string, unknown>;
  if (typeof rec.ref === "string") return rec.ref;
  if (typeof rec.selector === "string") return rec.selector;
  return rec.fullPage === true ? "full page" : "viewport";
});

const waitHeader = makeToolHeader("tool.wait", ({ target }) => {
  if (!target || typeof target !== "object" || Array.isArray(target)) return "networkidle";
  const rec = target as Record<string, unknown>;
  if (typeof rec.requestUrl === "string") return `request ${rec.requestUrl}`;
  if (typeof rec.selector === "string") return rec.selector;
  if (typeof rec.text === "string") return `"${rec.text}"`;
  if (typeof rec.url === "string") return `url ${rec.url}`;
  if (typeof rec.expression === "string") return rec.expression;
  if (typeof rec.loadState === "string") return rec.loadState;
  return "networkidle";
});

export default defineRendererPlugin({
  modules: [
    {
      resources: [
        {
          kind: BrowserResource.kind,
          label: messages["resource.label"],
          icon: <Globe size={16} />,
          card: browserCard,
        },
      ],
      cards: [
        cardRenderer(BrowserView, {
          ...browserCard,
          Header: BrowserHeader,
          Body: BrowserCard,
          panels: [
            { id: "console", label: messages["panel.console"], icon: <Terminal size={14} />, Body: BrowserConsolePanel },
            { id: "network", label: messages["panel.network"], icon: <Network size={14} />, Body: BrowserNetworkPanel },
          ],
        }),
      ],
      creations: [
        creationEntry(CreateBrowser, {
          id: "asterism.browser/page.local",
          label: messages["resource.label"],
          description: messages["resource.description"],
          icon: <Globe size={16} />,
          group: "resources",
          InputView: BrowserCreation,
          triggers: {
            menu: {},
            drop: {
              accepts: { urls: { schemes: ["http", "https"] } },
              toInput(item) {
                return item.kind === "url" ? { url: item.url } : null;
              },
            },
          },
        }),
      ],
      tools: [
        toolRenderer(BrowserRead, {
          label: messages["tool.read"],
          icon: <BookOpen size={14} />,
          input: { headerRenderer: readHeader },
          execution: { headerRenderer: readHeader, bodyRenderer: ReadBody },
          result: { headerRenderer: readHeader, bodyRenderer: ReadBody },
        }),
        toolRenderer(BrowserSee, {
          label: messages["tool.see"],
          icon: <Eye size={14} />,
          input: { headerRenderer: seeHeader },
          execution: { headerRenderer: seeHeader },
          result: { headerRenderer: seeHeader, bodyRenderer: SeeBody },
        }),
        toolRenderer(BrowserWait, {
          label: messages["tool.wait"],
          icon: <Clock size={14} />,
          input: { headerRenderer: waitHeader },
          execution: { headerRenderer: waitHeader },
          result: { headerRenderer: waitHeader, bodyRenderer: WaitBody },
        }),
        toolRenderer(BrowserNavigate, {
          label: messages["tool.navigate"],
          icon: <Compass size={14} />,
          input: { headerRenderer: navHeader },
          execution: { headerRenderer: navHeader, bodyRenderer: NavigateBody },
          result: { headerRenderer: navHeader, bodyRenderer: NavigateBody },
        }),
        toolRenderer(BrowserAct, {
          label: messages["tool.act"],
          icon: <MousePointerClick size={14} />,
          input: { headerRenderer: actHeader },
          execution: { headerRenderer: actHeader, bodyRenderer: ActBody },
          result: { headerRenderer: actHeader, bodyRenderer: ActBody },
        }),
        toolRenderer(BrowserEval, {
          label: messages["tool.eval"],
          icon: <Code size={14} />,
          input: { headerRenderer: evalHeader },
          execution: { headerRenderer: evalHeader, bodyRenderer: EvalBody },
          result: { headerRenderer: evalHeader, bodyRenderer: EvalBody },
        }),
      ],
    },
  ],
  settings: [
    {
      id: "browser",
      title: messages["settings.title"],
      summary: messages["settings.summary"],
      icon: Globe,
      Body: BrowserSettingsPage,
    },
  ],
});
