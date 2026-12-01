// Контент-скрипт перехвата кнопки микрофона и управления живой панелью записи в BB.
// 1. Перехватывает клик на микрофон, запуская глобальную сессию плагина.
// 2. Отображает аккуратную панель записи с живой анимацией звуковой волны в поле ввода.
// 3. Следует за пользователем при переходах между чатами без бесконечных циклов DOM и просадок FPS.

import { getComposerCaretOffset, rememberComposerCaretFromDocument } from "./composer-insert.ts";
import { globalVoiceSession, jobMatches, voiceScopeKey, type TranscriptionJobView, type VoicePlace, type VoiceTarget } from "./global-voice-session.ts";
import { improvementScope, manualImprovement } from "./manual-improvement.ts";
import { mountSpaceAndEnterDictation } from "./space-hold.ts";
import {
  DICTATION_BEHAVIOR_EVENT,
  dictationBehaviorFromSettings,
  publishDictationBehavior,
  readDictationBehavior,
  type DictationBehavior,
} from "./dictation-behavior.ts";
import { loadFrontendLanguage, observeFrontendLanguage, subscribeFrontendLanguage, words } from "./words.ts";
import {
  HOTKEY_EVENT,
  createPttState,
  detectHotkeyPlatform,
  eventMatchesHotkey,
  hotkeyFromSettings,
  pttInterrupted,
  pttKeyDown,
  pttKeyUp,
  pttTimerFired,
  readPublishedHotkeyConfig,
  shouldIgnoreTypingTarget,
  type PttState,
  type VoiceHotkeyConfig,
} from "./hotkey.ts";

export function findVoiceButton(target: EventTarget | null): HTMLElement | null {
  if (!target) return null;
  const isNode = typeof Node !== "undefined" ? target instanceof Node : true;
  if (!isNode) return null;
  const element =
    typeof Element !== "undefined" && !(target instanceof Element)
      ? (target as { parentElement?: HTMLElement | null }).parentElement
      : (target as HTMLElement);
  if (!element || typeof element.closest !== "function") return null;

  const button = element.closest("button");
  if (!button) return null;

  // Исключаем кнопки самой плашки записи (подтвердить / отменить / бейдж)
  if (button.closest("#bb-voice-active-bar")) {
    return null;
  }

  // Кнопка микрофона ОБЯЗАНА находиться в ряду действий поля ввода: там лежат свои кнопки BB.
  // Это исключает ложные срабатывания на треды в сайдбаре, ссылки, сообщения агента и на значки других
  // плагинов, которые те вставляют в само поле ввода: у квадратика помощника Lane Pilot в подсказке стоит
  // название задачи, и слово «voice» или «mic» в нём включало запись (2026-11-10).
  const inActionRow =
    button.closest("[data-promptbox-action-row]") !== null ||
    button.hasAttribute("data-promptbox-voice-trigger") ||
    button.hasAttribute("data-promptbox-voice-action") ||
    button.hasAttribute("data-voice-recording");
  if (!inActionRow) return null;

  // 1. Проверка aria-label и title на голосовые ключевые слова
  const aria = (button.getAttribute("aria-label") || "").trim().toLowerCase();
  const title = (button.getAttribute("title") || "").trim().toLowerCase();
  const hasVoiceLabel =
    aria.includes("голос") ||
    aria.includes("voice") ||
    aria.includes("микрофон") ||
    aria.includes("mic") ||
    title.includes("голос") ||
    title.includes("voice") ||
    title.includes("микрофон") ||
    title.includes("mic");

  // 2. Проверка data-атрибутов
  const hasVoiceAttr =
    button.hasAttribute("data-promptbox-voice-trigger") ||
    button.hasAttribute("data-promptbox-voice-action") ||
    button.hasAttribute("data-voice-recording");

  // 3. Проверка SVG иконки микрофона (Hugeicons Mic02Icon в BB)
  let hasMicSvg = false;
  const svg = button.querySelector("svg");
  if (svg) {
    const paths = svg.querySelectorAll("path");
    for (let i = 0; i < paths.length; i++) {
      const d = paths[i]?.getAttribute("d") || "";
      if (
        d.includes("12 18V22") ||
        d.includes("8 6C8 3.79086") ||
        d.includes("12 18H11.5208") ||
        d.includes("16 11V6Z")
      ) {
        hasMicSvg = true;
        break;
      }
    }
  }

  if (hasVoiceLabel || hasVoiceAttr || hasMicSvg) {
    return button;
  }

  return null;
}

export function resolveCurrentVoiceTarget(root?: HTMLElement | null): VoiceTarget {
  const composer = manualImprovement.getComposerForElement(
    root ?? (typeof document !== "undefined" ? (document.activeElement as Element | null) : null),
  );
  let promptContext: string | undefined;
  try {
    const scopeRoot = root ?? (typeof document !== "undefined" ? document : null);
    const editor = scopeRoot?.querySelector<HTMLElement>(
      '[data-promptbox] .tiptap.ProseMirror, [data-promptbox] textarea, [data-promptbox] [contenteditable="true"], [contenteditable="true"], textarea',
    );
    if (composer) {
      const full = composer.draft.text;
      const caret = editor ? getComposerCaretOffset(editor) : null;
      const before = caret !== null ? full.slice(0, caret) : full;
      if (before.trim()) promptContext = before.slice(-800);
    } else if (editor?.textContent) {
      promptContext = editor.textContent.slice(-800);
    }
  } catch {}

  const originPath = typeof window !== "undefined" ? window.location.pathname + window.location.search + window.location.hash : "/";

  let projectId: string | undefined =
    composer?.scope.kind === "new-thread" && composer.scope.projectId ? composer.scope.projectId : undefined;
  let threadId: string | undefined =
    composer?.scope.kind === "thread" ? composer.scope.threadId : undefined;

  if (typeof window !== "undefined") {
    const pathname = window.location.pathname;
    const projectThreadMatch = /\/projects\/([^/]+)\/threads\/([^/]+)/.exec(pathname);
    if (projectThreadMatch) {
      if (!projectId) projectId = projectThreadMatch[1];
      if (!threadId) threadId = projectThreadMatch[2];
    } else if (!threadId) {
      const threadMatch = /\/threads\/([^/]+)/.exec(pathname);
      if (threadMatch) {
        threadId = threadMatch[1];
      }
    }

    if (!threadId && window.location.hash) {
      const hashMatch = /#(thr_[a-z0-9]+)/.exec(window.location.hash);
      if (hashMatch) {
        threadId = hashMatch[1];
      }
    }
  }

  let threadTitle = "";
  // The page header names the page's thread; a side chat is another thread.
  const isSideComposer = Boolean(root?.closest?.('[data-app-composer-role="secondary"]'));
  if (!isSideComposer) try {
    const headerTitle = document.querySelector("header h1, [data-thread-title]")?.textContent?.trim();
    if (headerTitle) {
      threadTitle = headerTitle;
    } else if (document.title && !document.title.startsWith("bb")) {
      threadTitle = document.title.split("·")[0]?.trim() || "";
    }
  } catch {}

  return threadId
    ? { kind: "thread", threadId, projectId, originPath, threadTitle, promptContext }
    : { kind: "new-thread", projectId, originPath, threadTitle: "", promptContext };
}

/** The composer an element belongs to: the page's own one or a side chat's. */
export function composerRootOf(element: Element | null | undefined): HTMLElement | null {
  if (!element || typeof element.closest !== "function") return null;
  return element.closest<HTMLElement>("[data-app-composer]") ?? element.closest<HTMLElement>("[data-promptbox]");
}

function isShown(element: HTMLElement): boolean {
  return element.isConnected && (typeof element.getClientRects !== "function" || element.getClientRects().length > 0);
}

function visibleComposerRoots(): HTMLElement[] {
  const roots = Array.from(document.querySelectorAll<HTMLElement>("[data-app-composer]"));
  return (roots.length ? roots : Array.from(document.querySelectorAll<HTMLElement>("[data-promptbox]"))).filter(isShown);
}

function primaryComposerRoot(): HTMLElement | null {
  const primary = document.querySelector<HTMLElement>('[data-app-composer][data-app-composer-role="primary"]');
  return (primary && isShown(primary) ? primary : null) ?? visibleComposerRoots()[0] ?? null;
}

/** The composer with focus, else the page's own one. */
export function activeComposerRoot(): HTMLElement | null {
  const focused = typeof document !== "undefined" ? composerRootOf(document.activeElement) : null;
  return (focused && isShown(focused) ? focused : null) ?? primaryComposerRoot();
}

/** The chat a composer belongs to, as the session's jobs name it. */
export function currentVoicePlace(root?: HTMLElement | null): VoicePlace {
  const host = root ?? activeComposerRoot();
  const composer = host ? manualImprovement.getComposerForElement(host) : null;
  return composer
    ? { composerKey: composer.key, scopeKey: improvementScope(composer.scope) }
    : { composerKey: null, scopeKey: voiceScopeKey(resolveCurrentVoiceTarget(host)) };
}

/** The microphone if it is on; otherwise whether this chat's recording is still being transcribed. */
export function sessionStateFor(place: VoicePlace): "idle" | "recording" | "transcribing" {
  const snapshot = globalVoiceSession.getSnapshot();
  if (snapshot.state === "recording") return "recording";
  return snapshot.jobs.some((job) => jobMatches(job, place)) ? "transcribing" : "idle";
}

function latestJobFor(place: VoicePlace): TranscriptionJobView | null {
  const jobs = globalVoiceSession.getSnapshot().jobs;
  for (let i = jobs.length - 1; i >= 0; i -= 1) {
    if (jobMatches(jobs[i]!, place)) return jobs[i]!;
  }
  return null;
}

/** Where the current recording was started: its bar lives in this composer. */
let recordingRoot: HTMLElement | null = null;

/** Start dictation in this composer; a chat still transcribing its previous recording ignores it, as before. */
export function startVoiceRecordingIn(root: HTMLElement | null): Promise<boolean> {
  const host = root ?? activeComposerRoot();
  if (sessionStateFor(currentVoicePlace(host)) !== "idle") return Promise.resolve(false);
  const composer = host ? manualImprovement.getComposerForElement(host) : null;
  const target = resolveCurrentVoiceTarget(host);
  recordingRoot = host;
  return globalVoiceSession.startRecording(target, composer ?? undefined);
}

export function toggleVoiceRecording(root?: HTMLElement | null) {
  if (globalVoiceSession.getSnapshot().state === "recording") {
    void globalVoiceSession.stopAndTranscribe();
  } else {
    void startVoiceRecordingIn(root ?? null);
  }
}

function formatDuration(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes.toString().padStart(2, "0")}:${seconds.toString().padStart(2, "0")}`;
}

const BAR_WIDTH = 3;
const BAR_GAP = 2;
const BAR_PITCH = BAR_WIDTH + BAR_GAP;

const CHECK_SVG = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M20 6L9 17l-5-5"/></svg>`;
const SPINNER_SVG = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" style="animation:bb-voice-spin 0.9s linear infinite;"><path d="M12 2v4m0 12v4M4.93 4.93l2.83 2.83m8.48 8.48l2.83 2.83M2 12h4m12 0h4M4.93 19.07l2.83-2.83m8.48-8.48l2.83-2.83"/></svg>`;

function ensureVoiceStyles() {
  if (typeof document === "undefined") return;
  if (!document.getElementById("bb-voice-style")) {
    const style = document.createElement("style");
    style.id = "bb-voice-style";
    style.textContent = `
      @keyframes bb-voice-spin {
        from { transform: rotate(0deg); }
        to { transform: rotate(360deg); }
      }
    `;
    document.head.appendChild(style);
  }
}

export function mountVoiceInputInterceptor({ signal }: { signal?: AbortSignal } = {}) {
  ensureVoiceStyles();
  void loadFrontendLanguage(signal);
  const stopObservingLanguage = observeFrontendLanguage();

  let lastTriggerTime = 0;
  let lastPointerDownAt = 0;
  // A pointer click always follows its pointerdown, which already acted if it hit our button.
  // If it started elsewhere, the click is a leftover from a tap on whatever was there before:
  // on touch, bb sends on pointerup and swaps Send for the mic, and starting a recording puts
  // the bar's buttons under the finger.
  const isLeftoverClick = (event: Event, now = Date.now()) =>
    event.type === "click" && (event as MouseEvent).detail > 0 && now - lastPointerDownAt < 1500;
  let barElement: HTMLElement | null = null;
  let canvasElement: HTMLCanvasElement | null = null;
  let timerElement: HTMLElement | null = null;
  let confirmBtnElement: HTMLButtonElement | null = null;
  let cancelBtnElement: HTMLButtonElement | null = null;
  let badgeElement: HTMLButtonElement | null = null;
  let badgeLabel: HTMLElement | null = null;
  let lastBadgeVisible: boolean | null = null;
  let lastBadgeTitle = "";
  let animationFrameId: number | null = null;
  let syncIntervalId: number | null = null;
  let floatingTimeoutId: number | null = null;
  let resizeObserver: ResizeObserver | null = null;
  let promptBoxObserver: MutationObserver | null = null;
  let observedPromptBox: HTMLElement | null = null;

  let cssWidth = 0;
  let cssHeight = 0;
  let dpr = 1;
  let cachedCtx: CanvasRenderingContext2D | null = null;
  let frameCount = 0;
  const bars: number[] = [];

  const updateCanvasDimensions = () => {
    if (!canvasElement) return;
    dpr = window.devicePixelRatio || 1;
    const rect = canvasElement.getBoundingClientRect();
    const w = rect.width;
    const h = rect.height;
    if (w > 0 && h > 0 && (w !== cssWidth || h !== cssHeight)) {
      cssWidth = w;
      cssHeight = h;
      canvasElement.width = Math.round(w * dpr);
      canvasElement.height = Math.round(h * dpr);
      if (!cachedCtx) {
        cachedCtx = canvasElement.getContext("2d");
      }
      if (cachedCtx) {
        cachedCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      }
    }
  };

  // Единый перехватчик событий клика/нажатия на микрофон
  const handleMicTrigger = (event: Event) => {
    const micButton = findVoiceButton(event.target);
    const now = Date.now();
    if (event.type === "pointerdown") lastPointerDownAt = now;
    if (!micButton) return;

    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();

    if (isLeftoverClick(event, now)) return;

    if (now - lastTriggerTime < 350) return;
    lastTriggerTime = now;

    rememberComposerCaretFromDocument();
    toggleVoiceRecording(composerRootOf(micButton));
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.target && findVoiceButton(event.target)) {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        rememberComposerCaretFromDocument();
        toggleVoiceRecording(composerRootOf(event.target as Element));
        return;
      }
    }

  };

  // ✕ / Escape: the recording if there is one, otherwise this chat's transcription only.
  const cancelIn = (root?: HTMLElement | null) => {
    if (globalVoiceSession.getSnapshot().state === "recording") globalVoiceSession.cancelActiveRecording();
    else globalVoiceSession.cancelTranscriptions(currentVoicePlace(root));
  };

  const hotkeyPlatform = detectHotkeyPlatform();
  let hotkeyConfig: VoiceHotkeyConfig = readPublishedHotkeyConfig();
  let currentBehavior: DictationBehavior = readDictationBehavior();
  globalVoiceSession.setBehavior(currentBehavior);
  let pttState: PttState = createPttState();
  let pttTimer: number | null = null;

  const spaceDictation = mountSpaceAndEnterDictation({
    doc: document,
    win: window,
    holdSpaceEnabled: () => currentBehavior.holdSpace,
    holdSpaceAnywhere: () => currentBehavior.holdSpaceAnywhere,
    holdDelayMs: () => currentBehavior.spaceHoldDelayMs,
    spaceEnterSend: () => currentBehavior.spaceEnterSend,
    sendOnEnterDuringTranscription: () => currentBehavior.sendOnEnterDuringTranscription,
    getSessionState: (root) => sessionStateFor(currentVoicePlace(root)),
    startRecording: async (root) => {
      rememberComposerCaretFromDocument();
      return await startVoiceRecordingIn(root);
    },
    stopRecording: (opts) => globalVoiceSession.stopAndTranscribe(opts),
    requestSendAfterTranscription: (root) => globalVoiceSession.requestSendAfterTranscription(currentVoicePlace(root)),
    cancelRecording: (root) => cancelIn(root),
    insertSpace: (root) => {
      const composer = manualImprovement.getComposerForElement(root);
      if (composer) {
        composer.insert(" ");
        return;
      }
      try {
        document.execCommand("insertText", false, " ");
      } catch {}
    },
    focusComposer: (root) => {
      const composer = manualImprovement.getComposerForElement(root);
      if (composer && typeof (composer as { focus?: () => void }).focus === "function") {
        (composer as { focus: () => void }).focus();
        return;
      }
      root.querySelector<HTMLElement>('[contenteditable="true"], textarea')?.focus();
    },
  });

  // Пока клавишу держат, человек сам решает, когда закончить: тишина не в счёт.
  globalVoiceSession.setAutoStopSuppressor(() => pttState.mode === "holding" || spaceDictation.isHolding());

  const applyPttAction = (action: "start" | "stop" | "cancel" | "none") => {
    if (action === "cancel") {
      if (globalVoiceSession.getSnapshot().state === "recording") globalVoiceSession.cancelActiveRecording();
      return;
    }
    if (action === "start") {
      const snapshot = globalVoiceSession.getSnapshot();
      if (snapshot.state === "idle") {
        rememberComposerCaretFromDocument();
        void startVoiceRecordingIn(activeComposerRoot());
      }
    } else if (action === "stop") {
      const snapshot = globalVoiceSession.getSnapshot();
      if (snapshot.state === "recording") {
        rememberComposerCaretFromDocument();
        void globalVoiceSession.stopAndTranscribe();
      }
    }
  };

  const clearPttTimer = () => {
    if (pttTimer !== null) {
      window.clearTimeout(pttTimer);
      pttTimer = null;
    }
  };

  const armPttTimer = (delayMs: number) => {
    clearPttTimer();
    if (delayMs <= 0) return;
    pttTimer = window.setTimeout(() => {
      pttTimer = null;
      const next = pttTimerFired(pttState, Date.now());
      pttState = next.state;
      applyPttAction(next.action);
    }, delayMs);
  };

  const interruptPtt = () => {
    const next = pttInterrupted(pttState);
    if (next.action === "none") return;
    pttState = next.state;
    clearPttTimer();
    applyPttAction(next.action);
  };

  const onHotkeyDown = (event: KeyboardEvent) => {
    if (document.documentElement.dataset.bbVoiceHotkeyCapture === "1") return;
    if (event.repeat) return;
    if (!eventMatchesHotkey(event, hotkeyConfig, hotkeyPlatform)) {
      interruptPtt();
      return;
    }
    if (shouldIgnoreTypingTarget(hotkeyConfig, event.target as { closest?: (selector: string) => unknown } | null)) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    // A latched recording may have ended without the key (silence, mic click): start fresh.
    if (pttState.mode === "latched" && globalVoiceSession.getSnapshot().state !== "recording") {
      pttState = createPttState();
    }
    const next = pttKeyDown(pttState, Date.now());
    pttState = next.state;
    clearPttTimer();
    applyPttAction(next.action);
  };

  const onHotkeyUp = (event: KeyboardEvent) => {
    if (document.documentElement.dataset.bbVoiceHotkeyCapture === "1") return;
    if (!eventMatchesHotkey(event, hotkeyConfig, hotkeyPlatform)) return;
    event.preventDefault();
    const next = pttKeyUp(pttState, Date.now());
    pttState = next.state;
    if (next.delayMs > 0) {
      armPttTimer(next.delayMs);
    } else {
      clearPttTimer();
      applyPttAction(next.action);
    }
  };

  const onHotkeyConfig = (event: Event) => {
    const detail = (event as CustomEvent<VoiceHotkeyConfig>).detail;
    if (detail && typeof detail === "object") {
      hotkeyConfig = detail;
    } else {
      hotkeyConfig = readPublishedHotkeyConfig();
    }
  };

  const loadHotkeyFromServer = () => {
    void fetch("/api/v1/plugins/voice-input/rpc/state", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "null",
    })
      .then((res) => res.json())
      .then((raw: unknown) => {
        const payload =
          raw && typeof raw === "object" && "result" in raw
            ? (raw as { result: { settings?: Record<string, unknown> } }).result
            : (raw as { settings?: Record<string, unknown> });
        if (payload?.settings) {
          hotkeyConfig = hotkeyFromSettings(payload.settings, hotkeyPlatform);
          publishDictationBehavior(dictationBehaviorFromSettings(payload.settings));
        }
      })
      .catch(() => {});
  };

  const onBehaviorConfig = (event: Event) => {
    const detail = (event as CustomEvent<DictationBehavior>).detail;
    currentBehavior = detail && typeof detail === "object" ? detail : readDictationBehavior();
    globalVoiceSession.setBehavior(currentBehavior);
  };

  const onSelectionChange = () => {
    const snapshot = globalVoiceSession.getSnapshot();
    if (snapshot.state !== "idle" && snapshot.target) {
      const path = window.location.pathname;
      const onTarget =
        snapshot.target.kind === "thread" && snapshot.target.threadId
          ? path.includes(snapshot.target.threadId)
          : !path.includes("/threads/");
      if (!onTarget) return;
    }
    rememberComposerCaretFromDocument();
  };

  // Окно потеряло фокус с зажатой клавишей диктовки — почти всегда Alt+Tab
  // (Cmd+Tab): это переключение окон, не диктовка.
  const onWindowBlur = interruptPtt;

  window.addEventListener("pointerdown", handleMicTrigger, { capture: true, signal });
  window.addEventListener("click", handleMicTrigger, { capture: true, signal });
  window.addEventListener("keydown", onKeyDown, { capture: true, signal });
  window.addEventListener("keydown", onHotkeyDown, { capture: true, signal });
  window.addEventListener("keyup", onHotkeyUp, { capture: true, signal });
  window.addEventListener(HOTKEY_EVENT, onHotkeyConfig, { signal });
  window.addEventListener(DICTATION_BEHAVIOR_EVENT, onBehaviorConfig, { signal });
  window.addEventListener("blur", onWindowBlur, { signal });
  document.addEventListener("selectionchange", onSelectionChange, { signal });
  loadHotkeyFromServer();

  document.addEventListener("pointerdown", handleMicTrigger, { capture: true, signal });
  document.addEventListener("click", handleMicTrigger, { capture: true, signal });

  // Создание DOM-элементов панели один раз
  const createBarElement = () => {
    const bar = document.createElement("div");
    bar.id = "bb-voice-active-bar";
    bar.setAttribute("data-bb-ru-skip", "");

    // Кнопка отмены [ X ]
    const cancelBtn = document.createElement("button");
    cancelBtn.id = "bb-voice-cancel-btn";
    cancelBtn.type = "button";
    cancelBtn.title = words().voice.cancelRecording;
    cancelBtn.setAttribute("aria-label", words().voice.cancelRecording);
    cancelBtn.innerHTML = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12"/></svg>`;
    cancelBtn.style.cssText = `display:flex;width:34px;height:34px;min-width:34px;min-height:34px;align-items:center;justify-content:center;border-radius:9999px;border:none;background:transparent;cursor:pointer;color:var(--muted-foreground,#71717a);flex-shrink:0;touch-action:manipulation;-webkit-tap-highlight-color:transparent;user-select:none;`;

    let isCanceling = false;
    const handleCancel = (e: Event) => {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      if (isLeftoverClick(e)) return;
      if (isCanceling) return;
      isCanceling = true;
      setTimeout(() => {
        isCanceling = false;
      }, 800);
      cancelIn(barRoot);
    };
    cancelBtn.addEventListener("pointerdown", handleCancel, { capture: true });
    cancelBtn.addEventListener("click", handleCancel, { capture: true });
    cancelBtnElement = cancelBtn;
    bar.appendChild(cancelBtn);

    // Центр: волна + таймер + бейдж
    const center = document.createElement("div");
    center.id = "bb-voice-center-wrap";
    center.style.cssText = `position:relative;display:flex;min-width:0;flex:1;align-items:center;height:28px;gap:8px;`;

    canvasElement = document.createElement("canvas");
    canvasElement.style.cssText = `flex:1;height:100%;display:block;min-width:40px;-webkit-mask-image:linear-gradient(to right, transparent 0%, black 48px);mask-image:linear-gradient(to right, transparent 0%, black 48px);`;
    center.appendChild(canvasElement);

    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(() => {
        updateCanvasDimensions();
      });
      resizeObserver.observe(canvasElement);
    }

    timerElement = document.createElement("span");
    timerElement.style.cssText = `flex-shrink:0;font-family:monospace;font-size:12px;font-weight:600;color:var(--foreground,#27272a);`;
    center.appendChild(timerElement);

    const badge = document.createElement("button");
    badge.type = "button";
    badge.id = "bb-voice-badge";
    badge.style.cssText = `display:none;align-items:center;gap:5px;flex-shrink:0;max-width:220px;padding:3px 10px;border-radius:9999px;background:rgba(239,68,68,0.12);color:#ef4444;font-size:11px;font-weight:500;border:1px solid rgba(239,68,68,0.25);cursor:pointer;touch-action:manipulation;`;
    badge.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="flex-shrink:0;"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>`;
    
    badgeLabel = document.createElement("span");
    badgeLabel.style.cssText = `overflow:hidden;text-overflow:ellipsis;white-space:nowrap;`;
    badge.appendChild(badgeLabel);

    badge.onclick = (e) => {
      e.stopPropagation();
      const snapshot = globalVoiceSession.getSnapshot();
      if (snapshot.target?.originPath) {
        window.history.pushState(null, "", snapshot.target.originPath);
        window.dispatchEvent(new PopStateEvent("popstate"));
      }
    };
    badgeElement = badge;
    center.appendChild(badgeElement);

    bar.appendChild(center);

    // Кнопка подтверждения [ ✓ ]
    const confirmBtn = document.createElement("button");
    confirmBtn.id = "bb-voice-confirm-btn";
    confirmBtn.type = "button";
    confirmBtn.title = words().voice.finishRecording;
    confirmBtn.setAttribute("aria-label", words().voice.finishRecording);
    confirmBtn.innerHTML = CHECK_SVG;
    confirmBtn.style.cssText = `display:flex;width:34px;height:34px;min-width:34px;min-height:34px;align-items:center;justify-content:center;border-radius:9999px;border:none;background:#ef4444;color:#ffffff;cursor:pointer;flex-shrink:0;box-shadow:0 1px 3px rgba(0,0,0,0.3);touch-action:manipulation;-webkit-tap-highlight-color:transparent;user-select:none;`;

    let isConfirming = false;
    const handleConfirm = (e: Event) => {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      if (isLeftoverClick(e)) return;
      if (isConfirming) return;
      isConfirming = true;
      setTimeout(() => {
        isConfirming = false;
      }, 800);
      void globalVoiceSession.stopAndTranscribe();
    };
    confirmBtn.addEventListener("pointerdown", handleConfirm, { capture: true });
    confirmBtn.addEventListener("click", handleConfirm, { capture: true });
    confirmBtnElement = confirmBtn;
    bar.appendChild(confirmBtn);

    return bar;
  };

  const updateBadge = (visible: boolean, targetTitle: string) => {
    if (!badgeElement || !badgeLabel) return;
    if (visible !== lastBadgeVisible) {
      badgeElement.style.display = visible ? "flex" : "none";
      lastBadgeVisible = visible;
    }
    if (visible && (targetTitle !== lastBadgeTitle || badgeLabel.textContent !== words().voice.badgeLabel(targetTitle))) {
      badgeLabel.textContent = words().voice.badgeLabel(targetTitle);
      badgeElement.title = words().voice.badgeTitle(targetTitle);
      lastBadgeTitle = targetTitle;
    }
  };

  // The composer the bar sits in: the one recording, else one whose recording is being transcribed.
  let barRoot: HTMLElement | null = null;
  const barHost = (): { root: HTMLElement | null; job: TranscriptionJobView | null } | null => {
    const snapshot = globalVoiceSession.getSnapshot();
    if (snapshot.state === "recording") {
      const root = recordingRoot && isShown(recordingRoot) ? recordingRoot : activeComposerRoot();
      return { root, job: null };
    }
    if (!snapshot.jobs.length) return null;
    for (const root of [activeComposerRoot(), ...visibleComposerRoots()]) {
      const job = root ? latestJobFor(currentVoicePlace(root)) : null;
      if (job) return { root, job };
    }
    return null;
  };

  const scoped = (root: HTMLElement | null, selector: string): HTMLElement | null =>
    root ? (root.matches(selector) ? root : root.querySelector<HTMLElement>(selector)) : document.querySelector<HTMLElement>(selector);

  const barContainer = (root: HTMLElement | null) => {
    const promptBox = scoped(root, "[data-promptbox]");
    const promptBoxMain = scoped(root, "[data-promptbox-main]");
    const actionRow = scoped(root, "[data-promptbox-action-row]");
    // Компактный режим (мобильный экран или свёрнутое поле): панель перекрывает всё поле,
    // иначе внутри actionRow она сожмётся в узкую полоску. В развёрнутом — ложится в actionRow.
    const isCompact = Boolean(
      promptBox?.hasAttribute("data-promptbox-compact") ||
      scoped(root, "[data-promptbox-compact]") !== null ||
      (actionRow && (
        actionRow.classList.contains("gap-0") ||
        actionRow.classList.contains("right-2") ||
        (actionRow.parentElement && window.getComputedStyle(actionRow).position === "absolute")
      ))
    );
    const target = isCompact
      ? (promptBoxMain || promptBox || actionRow)
      : (actionRow || promptBoxMain || promptBox);
    return { target, isCompact, actionRow };
  };

  // Other composers on screen (the page's own and a side chat) waiting for their own transcription.
  const extraBars = new Map<HTMLElement, HTMLElement>();
  const syncExtraBars = (mainRoot: HTMLElement | null) => {
    const wanted = new Map<HTMLElement, TranscriptionJobView>();
    if (globalVoiceSession.getSnapshot().jobs.length) {
      for (const root of visibleComposerRoots()) {
        if (root === mainRoot) continue;
        const job = latestJobFor(currentVoicePlace(root));
        if (job) wanted.set(root, job);
      }
    }
    for (const [root, element] of extraBars) {
      if (!wanted.has(root)) {
        element.remove();
        extraBars.delete(root);
      }
    }
    for (const [root, job] of wanted) {
      let element = extraBars.get(root);
      if (!element) {
        element = document.createElement("div");
        element.className = "bb-voice-transcribing-bar";
        element.setAttribute("data-bb-ru-skip", "");
        const cancel = document.createElement("button");
        cancel.type = "button";
        cancel.innerHTML = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12"/></svg>`;
        cancel.style.cssText = `display:flex;width:34px;height:34px;min-width:34px;align-items:center;justify-content:center;border-radius:9999px;border:none;background:transparent;cursor:pointer;color:var(--muted-foreground,#71717a);flex-shrink:0;`;
        const stop = (event: Event) => {
          event.preventDefault();
          event.stopPropagation();
          event.stopImmediatePropagation();
        };
        cancel.addEventListener("pointerdown", stop, { capture: true });
        cancel.addEventListener("click", (event) => {
          stop(event);
          globalVoiceSession.cancelTranscriptions(currentVoicePlace(root));
        }, { capture: true });
        const label = document.createElement("span");
        label.style.cssText = `flex:1;min-width:0;font-family:monospace;font-size:12px;font-weight:600;color:var(--foreground,#27272a);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;`;
        const spinner = document.createElement("span");
        spinner.innerHTML = SPINNER_SVG;
        spinner.style.cssText = `display:flex;width:34px;height:34px;min-width:34px;align-items:center;justify-content:center;border-radius:9999px;background:#ef4444;color:#ffffff;opacity:0.75;flex-shrink:0;`;
        element.append(cancel, label, spinner);
        element.style.cssText = `position:absolute;top:0;left:0;right:0;bottom:0;z-index:1000;background:var(--card,#ffffff);color:var(--card-foreground,#09090b);border-radius:inherit;display:flex;align-items:center;justify-content:space-between;padding:0 12px;gap:10px;box-shadow:inset 0 0 0 1px rgba(239,68,68,0.45);`;
        extraBars.set(root, element);
      }
      const text = job.sendPending ? words().voice.transcribingAndSending : words().voice.transcribing;
      const label = element.children[1] as HTMLElement;
      if (label.textContent !== text) label.textContent = text;
      const cancel = element.firstElementChild as HTMLElement;
      cancel.title = words().voice.cancelRecording;
      cancel.setAttribute("aria-label", words().voice.cancelRecording);
      const { target } = barContainer(root);
      if (target && element.parentElement !== target) target.appendChild(element);
    }
  };

  const updatePromptBoxObserver = () => {
    const currentPromptBox = scoped(barRoot, "[data-promptbox]");
    if (currentPromptBox === observedPromptBox) return;

    if (promptBoxObserver) {
      promptBoxObserver.disconnect();
      promptBoxObserver = null;
      observedPromptBox = null;
    }

    if (currentPromptBox) {
      observedPromptBox = currentPromptBox;
      promptBoxObserver = new MutationObserver(() => {
        syncBarPosition();
      });
      promptBoxObserver.observe(currentPromptBox, {
        attributes: true,
        attributeFilter: ["data-promptbox-compact", "class", "style"],
      });
    }
  };

  // Проверка и синхронизация позиции бара без вызова бесконечных циклов и reflow
  const syncBarPosition = () => {
    const snapshot = globalVoiceSession.getSnapshot();
    const host = barHost();
    barRoot = host?.root ?? null;
    syncExtraBars(host ? barRoot : null);
    if (!host) {
      if (barElement) {
        barElement.remove();
        barElement = null;
        canvasElement = null;
        cachedCtx = null;
        timerElement = null;
        confirmBtnElement = null;
        cancelBtnElement = null;
        badgeElement = null;
        badgeLabel = null;
        lastBadgeVisible = null;
        lastBadgeTitle = "";
      }
      if (promptBoxObserver) {
        promptBoxObserver.disconnect();
        promptBoxObserver = null;
        observedPromptBox = null;
      }
      for (const actionRow of Array.from(document.querySelectorAll<HTMLElement>("[data-promptbox-action-row]"))) {
        actionRow.style.removeProperty("left");
        actionRow.style.removeProperty("right");
        actionRow.style.removeProperty("width");
      }
      if (animationFrameId !== null) {
        cancelAnimationFrame(animationFrameId);
        animationFrameId = null;
      }
      if (syncIntervalId !== null) {
        clearInterval(syncIntervalId);
        syncIntervalId = null;
      }
      if (floatingTimeoutId !== null) {
        clearTimeout(floatingTimeoutId);
        floatingTimeoutId = null;
      }
      if (resizeObserver) {
        resizeObserver.disconnect();
        resizeObserver = null;
      }
      return;
    }

    updatePromptBoxObserver();

    if (!barElement) {
      barElement = createBarElement();
      startCanvasWaveform();
    }

    const { target: targetContainer, isCompact, actionRow } = barContainer(barRoot);

    const currentPath = window.location.pathname + window.location.hash;
    // The bar sits in the recording's own composer, or the recording's chat is on screen.
    const isCurrentThread = host.job !== null || (recordingRoot !== null && barRoot === recordingRoot) || (
      snapshot.target?.kind === "thread" && snapshot.target.threadId
        ? currentPath.includes(snapshot.target.threadId)
        : !currentPath.includes("/threads/") && !currentPath.includes("#thr_"));
    const targetTitle =
      snapshot.target?.threadTitle || (snapshot.target?.kind === "new-thread" ? words().voice.newChat : words().voice.chat);
    const isTranscribing = host.job !== null;

    const cancelBtn = barElement.querySelector<HTMLButtonElement>("#bb-voice-cancel-btn");
    if (cancelBtn) {
      cancelBtn.title = words().voice.cancelRecording;
      cancelBtn.setAttribute("aria-label", words().voice.cancelRecording);
    }

    const transcribingLabel = host.job?.sendPending ? words().voice.transcribingAndSending : words().voice.transcribing;

    // Обновляем состояние кнопки подтверждения / спиннера
    if (confirmBtnElement) {
      if (isTranscribing) {
        confirmBtnElement.disabled = true;
        confirmBtnElement.style.opacity = "0.75";
        confirmBtnElement.style.cursor = "default";
        confirmBtnElement.innerHTML = SPINNER_SVG;
        confirmBtnElement.title = transcribingLabel;
        confirmBtnElement.setAttribute("aria-label", transcribingLabel);
      } else {
        confirmBtnElement.disabled = false;
        confirmBtnElement.style.opacity = "1";
        confirmBtnElement.style.cursor = "pointer";
        confirmBtnElement.innerHTML = CHECK_SVG;
        confirmBtnElement.title = words().voice.finishRecording;
        confirmBtnElement.setAttribute("aria-label", words().voice.finishRecording);
      }
    }

    // Обновляем таймер при необходимости
    if (timerElement) {
      const nextText = isTranscribing ? transcribingLabel : formatDuration(globalVoiceSession.getDurationMs());
      if (timerElement.textContent !== nextText) {
        timerElement.textContent = nextText;
      }
    }

    // Обновляем бейдж возврата без layout thrashing
    updateBadge(!isCurrentThread, targetTitle);

    // Размещение
    if (targetContainer) {
      if (floatingTimeoutId !== null) {
        clearTimeout(floatingTimeoutId);
        floatingTimeoutId = null;
      }
      if (barElement.parentElement !== targetContainer) {
        barElement.style.cssText = `position:absolute;top:0;left:0;right:0;bottom:0;z-index:1000;background:var(--card,#ffffff);color:var(--card-foreground,#09090b);border-radius:inherit;display:flex;align-items:center;justify-content:space-between;padding:0 12px;gap:10px;box-shadow:inset 0 0 0 1px rgba(239,68,68,0.45);`;
        targetContainer.appendChild(barElement);
        updateCanvasDimensions();
      }
      // Страховка на случай, если целевым контейнером остался actionRow в компактном виде
      if (isCompact && actionRow && targetContainer === actionRow) {
        actionRow.style.setProperty("left", "0", "important");
        actionRow.style.setProperty("right", "0", "important");
        actionRow.style.setProperty("width", "100%", "important");
      }
    } else {
      // При смене треда React может кратковременно перемонтировать actionRow.
      // Не прыгаем сразу в document.body, чтобы избежать мерцания и ресайза канваса.
      if (barElement.parentElement !== document.body && floatingTimeoutId === null) {
        floatingTimeoutId = window.setTimeout(() => {
          floatingTimeoutId = null;
          if (!barElement) return;
          const { target: freshTarget } = barContainer(barHost()?.root ?? null);

          if (freshTarget && barElement) {
            if (barElement.parentElement !== freshTarget) {
              barElement.style.cssText = `position:absolute;top:0;left:0;right:0;bottom:0;z-index:1000;background:var(--card,#ffffff);color:var(--card-foreground,#09090b);border-radius:inherit;display:flex;align-items:center;justify-content:space-between;padding:0 12px;gap:10px;box-shadow:inset 0 0 0 1px rgba(239,68,68,0.45);`;
              freshTarget.appendChild(barElement);
              updateCanvasDimensions();
            }
          } else if (barElement && barElement.parentElement !== document.body) {
            barElement.style.cssText = `position:fixed;bottom:24px;right:24px;z-index:99999;background:var(--card,#ffffff);color:var(--card-foreground,#09090b);border-radius:9999px;display:flex;align-items:center;justify-content:space-between;padding:4px 14px;gap:10px;box-shadow:0 10px 25px -5px rgba(0,0,0,0.3);border:1px solid rgba(239,68,68,0.4);min-width:260px;`;
            document.body.appendChild(barElement);
            updateCanvasDimensions();
          }
        }, 180);
      }
    }
  };

  // Анимация волны на Canvas с нулевым forced reflow
  const startCanvasWaveform = () => {
    if (animationFrameId !== null) return;

    const tick = () => {
      const snapshot = globalVoiceSession.getSnapshot();
      if (!barElement) {
        animationFrameId = null;
        return;
      }

      if (canvasElement && cssWidth > 0 && cssHeight > 0) {
        if (!cachedCtx) {
          cachedCtx = canvasElement.getContext("2d");
        }
        if (cachedCtx) {
          frameCount++;
          // Сэмплируем амплитуду каждые 2 кадра (30 FPS) для равномерного спокойного движения
          if (frameCount % 2 === 0) {
            const amp = snapshot.state === "recording" ? globalVoiceSession.getAudioAmplitude() : 0.05;
            bars.push(amp);
            if (bars.length > 500) {
              bars.shift();
            }
          }

          cachedCtx.clearRect(0, 0, cssWidth, cssHeight);

          const barCount = Math.max(1, Math.floor(cssWidth / BAR_PITCH));
          const midY = cssHeight / 2;
          const maxHalf = Math.max(0, (cssHeight * 0.85 - BAR_WIDTH) / 2);

          cachedCtx.lineCap = "round";
          cachedCtx.lineWidth = BAR_WIDTH;
          cachedCtx.strokeStyle = "#ef4444";
          cachedCtx.beginPath();

          const visibleCount = Math.min(bars.length, barCount);
          for (let i = 0; i < visibleCount; i++) {
            const barAmp = bars[bars.length - 1 - i] ?? 0;
            const cx = cssWidth - BAR_WIDTH / 2 - i * BAR_PITCH;
            if (cx + BAR_WIDTH < 0) break;
            const half = barAmp * maxHalf;
            cachedCtx.moveTo(cx, midY - half);
            cachedCtx.lineTo(cx, midY + half);
          }
          cachedCtx.stroke();
        }
      }

      // Обновление таймера раз в кадр (меняет DOM только раз в секунду)
      if (timerElement && snapshot.state === "recording") {
        const t = formatDuration(globalVoiceSession.getDurationMs());
        if (timerElement.textContent !== t) {
          timerElement.textContent = t;
        }
      }

      animationFrameId = requestAnimationFrame(tick);
    };

    animationFrameId = requestAnimationFrame(tick);
  };

  let lastSessionState: string = "idle";
  let lastTargetId: string = "";
  let lastJobs = globalVoiceSession.getSnapshot().jobs;

  const onSessionChange = () => {
    const snapshot = globalVoiceSession.getSnapshot();
    const targetId = `${snapshot.target?.kind}:${snapshot.target?.threadId ?? ""}:${snapshot.target?.threadTitle ?? ""}`;

    // Запускаем пересчёт DOM только при смене записи, её чата или списка распознаваний
    if (snapshot.state !== lastSessionState || targetId !== lastTargetId || snapshot.jobs !== lastJobs) {
      const recorderChanged = snapshot.state !== lastSessionState;
      lastSessionState = snapshot.state;
      lastTargetId = targetId;
      lastJobs = snapshot.jobs;
      if (snapshot.state === "idle" && recorderChanged) recordingRoot = null;

      if (snapshot.state !== "idle" || snapshot.jobs.length > 0) {
        if (syncIntervalId === null) {
          syncIntervalId = window.setInterval(syncBarPosition, 600);
        }
      } else {
        if (syncIntervalId !== null) {
          clearInterval(syncIntervalId);
          syncIntervalId = null;
        }
        if (pttState.mode === "latched" && snapshot.state === "idle") {
          pttState = createPttState();
          clearPttTimer();
        }
      }
      syncBarPosition();
      spaceDictation.notifySessionStateChanged();
    }
  };

  const onNavigation = () => {
    syncBarPosition();
  };

  const onVisibilityChange = () => {
    if (document.visibilityState === "visible") {
      globalVoiceSession.resumeAudioContext();
      syncBarPosition();
      updateCanvasDimensions();
    }
  };

  window.addEventListener("popstate", onNavigation, { signal });
  window.addEventListener("hashchange", onNavigation, { signal });
  document.addEventListener("visibilitychange", onVisibilityChange, { signal });

  const origPushState = typeof window !== "undefined" ? window.history.pushState : null;
  const origReplaceState = typeof window !== "undefined" ? window.history.replaceState : null;

  if (origPushState && origReplaceState) {
    window.history.pushState = function (...args) {
      const res = origPushState.apply(this, args);
      onNavigation();
      return res;
    };
    window.history.replaceState = function (...args) {
      const res = origReplaceState.apply(this, args);
      onNavigation();
      return res;
    };
  }

  const unsubscribeSession = globalVoiceSession.subscribe(onSessionChange);
  const unsubscribeLanguage = subscribeFrontendLanguage(syncBarPosition);

  return () => {
    window.removeEventListener("pointerdown", handleMicTrigger, { capture: true });
    window.removeEventListener("click", handleMicTrigger, { capture: true });
    window.removeEventListener("keydown", onKeyDown, { capture: true });
    window.removeEventListener("keydown", onHotkeyDown, { capture: true });
    window.removeEventListener("keyup", onHotkeyUp, { capture: true });
    window.removeEventListener(HOTKEY_EVENT, onHotkeyConfig);
    window.removeEventListener(DICTATION_BEHAVIOR_EVENT, onBehaviorConfig);
    window.removeEventListener("blur", onWindowBlur);
    spaceDictation.dispose();
    clearPttTimer();

    document.removeEventListener("pointerdown", handleMicTrigger, { capture: true });
    document.removeEventListener("click", handleMicTrigger, { capture: true });

    window.removeEventListener("popstate", onNavigation);
    window.removeEventListener("hashchange", onNavigation);
    document.removeEventListener("visibilitychange", onVisibilityChange);

    if (origPushState && typeof window !== "undefined") {
      window.history.pushState = origPushState;
    }
    if (origReplaceState && typeof window !== "undefined") {
      window.history.replaceState = origReplaceState;
    }

    unsubscribeSession();
    unsubscribeLanguage();
    stopObservingLanguage();
    if (promptBoxObserver) {
      promptBoxObserver.disconnect();
      promptBoxObserver = null;
      observedPromptBox = null;
    }
    if (barElement) {
      barElement.remove();
      barElement = null;
      cachedCtx = null;
    }
    for (const element of extraBars.values()) element.remove();
    extraBars.clear();
    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }
    if (animationFrameId !== null) {
      cancelAnimationFrame(animationFrameId);
      animationFrameId = null;
    }
    if (syncIntervalId !== null) {
      clearInterval(syncIntervalId);
      syncIntervalId = null;
    }
    if (floatingTimeoutId !== null) {
      clearTimeout(floatingTimeoutId);
      floatingTimeoutId = null;
    }
  };
}
