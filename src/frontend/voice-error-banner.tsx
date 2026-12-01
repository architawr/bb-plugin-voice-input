import React, { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { HugeiconsIcon } from "@hugeicons/react";
import {
  AlertCircleIcon,
  ArrowReloadHorizontalIcon,
  Cancel01Icon,
  Download01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useComposer } from "@get-bb/plugin-sdk/app";
import { Button } from "../../components/ui/button";
import {
  globalVoiceSession,
  jobMatches,
  type FailedTranscriptionView,
} from "./global-voice-session.ts";
import { improvementScope } from "./manual-improvement.ts";
import { frontendLanguage, subscribeFrontendLanguage, words } from "./words.ts";

function formatClipDuration(ms: number): string {
  const totalSeconds = Math.max(1, Math.round(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, "0")}`;
}

function formatClipSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function FailedRecordingCard({
  item,
  busy,
  compact,
  onRetry,
  onDownload,
  onDismiss,
}: {
  item: FailedTranscriptionView;
  busy: boolean;
  compact: boolean;
  onRetry: () => void;
  onDownload: () => boolean;
  onDismiss: () => void;
}) {
  const t = words().voice;
  const [downloaded, setDownloaded] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    };
  }, []);

  const handleDownload = () => {
    if (onDownload()) {
      setDownloaded(true);
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        setDownloaded(false);
        timerRef.current = null;
      }, 2200);
    }
  };

  return (
    <div
      className="vi-error-card flex flex-col gap-2.5 p-3 text-sm"
      role="alert"
      aria-live="assertive"
      data-voice-error-id={item.id}
    >
      <div className="flex items-start gap-2.5">
        <div className="vi-error-icon flex h-7 w-7 shrink-0 items-center justify-center rounded-full">
          <HugeiconsIcon icon={AlertCircleIcon} size={16} aria-hidden="true" />
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="font-medium leading-snug text-foreground">
              {t.errorTitle}
            </span>
            <span className="vi-error-meta inline-flex items-center rounded-full px-2 py-0.5 font-mono text-[11px] leading-none">
              {formatClipDuration(item.durationMs)} · {formatClipSize(item.sizeBytes)}
            </span>
            {item.sendPending && (
              <span className="vi-error-send-pill inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium leading-none">
                {t.errorWillSend}
              </span>
            )}
          </div>
          <p className="m-0 break-words text-xs leading-relaxed text-muted-foreground">
            {item.error}
          </p>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 w-7 shrink-0 rounded-full p-0 text-muted-foreground hover:text-foreground"
          aria-label={t.errorDismiss}
          onClick={onDismiss}
        >
          <HugeiconsIcon icon={Cancel01Icon} size={14} aria-hidden="true" />
        </Button>
      </div>

      <div className={compact ? "flex flex-wrap items-center gap-1.5" : "flex flex-wrap items-center gap-1.5 pl-9"}>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={compact ? "vi-error-btn-retry h-8 flex-1 gap-1.5 rounded-lg px-2.5 text-xs font-medium" : "vi-error-btn-retry h-7 gap-1.5 rounded-lg px-2.5 text-xs font-medium"}
          disabled={busy}
          onClick={onRetry}
        >
          <HugeiconsIcon icon={ArrowReloadHorizontalIcon} size={13} aria-hidden="true" />
          <span>{t.errorRetry}</span>
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={compact ? "vi-error-btn-download h-8 flex-1 gap-1.5 rounded-lg px-2.5 text-xs font-medium" : "vi-error-btn-download h-7 gap-1.5 rounded-lg px-2.5 text-xs font-medium"}
          onClick={handleDownload}
        >
          <HugeiconsIcon icon={downloaded ? Tick02Icon : Download01Icon} size={13} aria-hidden="true" />
          <span>{downloaded ? t.errorDownloaded : t.errorDownload}</span>
        </Button>
      </div>
    </div>
  );
}

export function VoiceErrorBanner() {
  const composer = useComposer();
  const snapshot = useSyncExternalStore(globalVoiceSession.subscribe, globalVoiceSession.getSnapshot);
  useSyncExternalStore(subscribeFrontendLanguage, frontendLanguage);

  const place = { composerKey: composer.key, scopeKey: improvementScope(composer.scope) };
  const failed = snapshot.failedJobs.filter((item) => jobMatches(item, place));
  if (failed.length === 0) return null;

  const busy = snapshot.jobs.some((job) => jobMatches(job, place));
  const compact = composer.layout === "compact";

  return (
    <div className="flex flex-col gap-2">
      {failed.map((item) => (
        <FailedRecordingCard
          key={item.id}
          item={item}
          busy={busy}
          compact={compact}
          onRetry={() => void globalVoiceSession.retryFailedTranscription(item.id, composer)}
          onDownload={() => globalVoiceSession.downloadFailedTranscription(item.id)}
          onDismiss={() => globalVoiceSession.dismissFailedTranscription(item.id)}
        />
      ))}
    </div>
  );
}
