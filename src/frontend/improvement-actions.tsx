import React, { useEffect, useRef, useSyncExternalStore } from "react";
import { HugeiconsIcon } from "@hugeicons/react";
import { MagicWand01Icon } from "@hugeicons/core-free-icons";
import { useComposer, useRealtime, useSdk, type PluginComposerApi } from "@get-bb/plugin-sdk/app";
import { Button } from "../../components/ui/button";
import { manualImprovement } from "./manual-improvement.ts";
import { globalVoiceSession } from "./global-voice-session.ts";
import { frontendLanguage, subscribeFrontendLanguage, words } from "./words.ts";
import { getDictationSettings, isAiPassContextDraftEnabled, isAiPassThreadContextEnabled, loadDictationSettings, manualEditingEnabled, subscribeDictationSettings } from "./dictation-settings.ts";

export async function improveDictation(composer: PluginComposerApi) {
  if (!manualEditingEnabled() || composer.isSubmitting || composer.isSubmittingBlocked) return;
  const entrySnapshot = manualImprovement.get(composer.key);
  await manualImprovement.improve(composer, async (text) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 40_000);
    const includeContext = isAiPassThreadContextEnabled();
    const includeDraft = isAiPassContextDraftEnabled();
    const draftBefore =
      includeDraft && entrySnapshot && entrySnapshot.from > 0
        ? composer.draft.text.slice(0, entrySnapshot.from).slice(-800)
        : undefined;
    const contextFields = includeContext
      ? {
          ...(composer.scope.kind === "thread" ? { threadId: composer.scope.threadId } : {}),
          ...(composer.scope.kind === "new-thread" && composer.scope.projectId ? { projectId: composer.scope.projectId } : {}),
          ...(draftBefore?.trim() ? { draftBefore } : {}),
        }
      : {};
    try {
      const response = await fetch("/api/v1/plugins/voice-input/rpc/improveText", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ text, uiLanguage: frontendLanguage(), ...contextFields }), signal: controller.signal,
      });
      const raw = await response.json();
      const result = raw?.result ?? raw;
      if (!response.ok || result?.ok !== true || typeof result.text !== "string") {
        throw new Error(typeof result?.error === "string" ? result.error : words().improvement.failed);
      }
      return result.text;
    } finally { clearTimeout(timer); }
  });
}

function useImprovement() {
  const composer = useComposer();
  const version = useSyncExternalStore(manualImprovement.subscribe, manualImprovement.getVersion);
  const settings = useSyncExternalStore(subscribeDictationSettings, getDictationSettings);
  const enabled = manualEditingEnabled();
  useSyncExternalStore(subscribeFrontendLanguage, frontendLanguage);
  useEffect(() => manualImprovement.register(composer), [composer, composer.key]);
  // Enter pressed during a transcription sends the draft even after the user left that chat.
  const sdk = useSdk();
  useEffect(() => globalVoiceSession.setThreadSender({
    send: async (request) => { await sdk.threads.send(request); },
    spawn: async (request) => { await sdk.threads.spawn(request); },
  }), [sdk]);
  useEffect(() => {
    manualImprovement.sync(composer);
  }, [composer, composer.key, composer.draft, version, enabled, settings.aiPassMode]);
  useRealtime("state-changed", () => { void loadDictationSettings(); });
  useEffect(() => composer.onSubmitted(() => {
    manualImprovement.clear(composer.key);
  }), [composer, composer.key]);
  return { composer, entry: manualImprovement.get(composer.key), t: words().improvement, enabled };
}

export function ImprovementAction() {
  const { composer, entry, t, enabled } = useImprovement();
  const anchorRef = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const root = anchorRef.current?.closest<HTMLElement>("[data-app-composer]") ?? null;
    return manualImprovement.bindRoot(composer.key, root);
  }, [composer.key, enabled]);
  if (!enabled) return <span ref={anchorRef} hidden aria-hidden="true" />;
  return (
    <span ref={anchorRef} title={t.hint}>
      <Button type="button" variant="ghost" size="sm" aria-label={t.improve}
        disabled={!entry || entry.status === "busy" || composer.isSubmittingBlocked}
        onClick={() => void improveDictation(composer)}>
        <HugeiconsIcon icon={MagicWand01Icon} size={16} aria-hidden="true" />
        <span>{entry?.status === "busy" ? t.busy : t.improve}</span>
      </Button>
    </span>
  );
}

export function ImprovementBanner() {
  const { composer, entry, t, enabled } = useImprovement();
  if (!enabled || !entry) return null;
  const compact = composer.layout === "compact";
  const visible = entry.status !== "idle" || entry.error || compact;
  if (!visible) return null;
  return (
    <div className="vi-improvement flex flex-col gap-2 p-2 text-sm" role="status" aria-live="polite">
      {entry.status === "busy" && <span>{t.busy}</span>}
      {entry.error && <span className="text-destructive">{entry.error === "mentions" ? t.mentions : entry.error === "empty" ? t.empty : `${t.failed} ${entry.error}`}</span>}
      {entry.status === "preview" && <>
        <span>{t.changed}</span>
        <p className="max-h-48 overflow-auto whitespace-pre-wrap">{entry.result}</p>
        <div className="flex gap-2">
          <Button type="button" className="vi-accent" size="sm" disabled={composer.isSubmittingBlocked} onClick={() => manualImprovement.apply(composer)}>{t.apply}</Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => manualImprovement.clear(composer.key)}>{t.dismiss}</Button>
        </div>
      </>}
      {entry.status === "done" && entry.undo && <div className="flex items-center gap-2">
        <span>{t.done}</span>
        <Button type="button" size="sm" variant="ghost" onClick={() => manualImprovement.undo(composer)}>{t.undo}</Button>
      </div>}
      {compact && entry.status === "idle" && <Button type="button" size="sm" variant="outline"
        disabled={composer.isSubmittingBlocked} onClick={() => void improveDictation(composer)}>{t.improve}</Button>}
    </div>
  );
}
