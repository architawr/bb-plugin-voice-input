// Управление диктовкой через удержание Space (в поле ввода и вне фокуса в чате)
// и клавиши Enter / Escape во время записи и распознавания.

export const SPACE_HOLD_MS = 300;
export const COMPOSER_ROOT_SELECTOR = "[data-app-composer], [data-promptbox]";
export const EDITOR_FIELD_SELECTOR = '[contenteditable="true"], textarea';
export const NON_COMPOSER_INPUT_SELECTOR =
  'input, textarea, select, [contenteditable="true"], .xterm, [data-terminal]';
export const INTERACTIVE_TAP_SELECTOR =
  'button, [role="button"], [role="checkbox"], [role="switch"]';
export const OVERLAY_SELECTOR =
  '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-promptbox-typeahead-menu]';

export type SpaceFinish = "draft" | "send" | "cancel";

const FINISH_RANK: Record<SpaceFinish, number> = {
  draft: 0,
  send: 1,
  cancel: 2,
};

export interface SpaceDictationHost {
  doc: Document;
  win: Window;
  holdSpaceEnabled: () => boolean;
  holdSpaceAnywhere?: () => boolean;
  spaceEnterSend?: () => boolean;
  sendOnEnterDuringTranscription: () => boolean;
  /** The state for this composer (the focused one when omitted): its chat may be transcribing while another is not. */
  getSessionState: (root?: HTMLElement | null) => "idle" | "recording" | "transcribing" | "error";
  startRecording: (root: HTMLElement) => Promise<boolean>;
  stopRecording: (options?: { forceSend?: boolean }) => Promise<void> | void;
  requestSendAfterTranscription: (root?: HTMLElement | null) => boolean;
  cancelRecording: (root?: HTMLElement | null) => void;
  insertSpace: (root: HTMLElement) => void;
  focusComposer: (root: HTMLElement) => void;
  holdDelayMs?: number | (() => number);
}

export interface SpaceDictationController {
  isHolding: () => boolean;
  notifySessionStateChanged: () => void;
  dispose: () => void;
}

export function isElementVisible(element: HTMLElement, win: Window): boolean {
  if (!element.isConnected) return false;
  if (typeof element.getClientRects === "function" && element.getClientRects().length === 0) {
    return false;
  }
  return win.getComputedStyle?.(element)?.visibility !== "hidden";
}

function isTextEntryElement(element: Element | null): boolean {
  return Boolean(element?.closest?.('input, textarea, select, [contenteditable="true"]'));
}

export function mountSpaceAndEnterDictation(host: SpaceDictationHost): SpaceDictationController {
  const { doc, win } = host;
  const resolveDelayMs = (): number => {
    const raw = typeof host.holdDelayMs === "function" ? host.holdDelayMs() : host.holdDelayMs;
    return typeof raw === "number" && Number.isFinite(raw) && raw >= 10 ? raw : SPACE_HOLD_MS;
  };

  let swallowedEnter = false;
  let swallowSpaceUp = false;
  let lastActiveRoot: HTMLElement | null = null;
  let hold: {
    root: HTMLElement;
    inEditor: boolean;
    interactiveTapTarget: HTMLElement | null;
    started: boolean;
    starting: boolean;
    released: boolean;
    finish: SpaceFinish;
  } | null = null;
  let holdTimer: ReturnType<typeof setTimeout> | undefined;
  let refocusRoot: HTMLElement | null = null;

  const clearHoldTimer = () => {
    if (holdTimer !== undefined) {
      clearTimeout(holdTimer);
      holdTimer = undefined;
    }
  };

  const consume = (event: KeyboardEvent) => {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
  };

  const blockedByOverlay = (): boolean => {
    const nodes = doc.querySelectorAll<HTMLElement>(OVERLAY_SELECTOR);
    for (let i = 0; i < nodes.length; i += 1) {
      if (isElementVisible(nodes[i]!, win)) return true;
    }
    return false;
  };

  const findComposerRoot = (element: Element | null): HTMLElement | null => {
    if (!element || typeof element.closest !== "function") return null;
    return (
      element.closest<HTMLElement>("[data-app-composer]") ??
      element.closest<HTMLElement>("[data-promptbox]")
    );
  };

  const resolveUnfocusedComposerRoot = (): HTMLElement | null => {
    if (lastActiveRoot && isElementVisible(lastActiveRoot, win)) {
      return lastActiveRoot;
    }
    const appRoots = Array.from(doc.querySelectorAll<HTMLElement>("[data-app-composer]")).filter((el) =>
      isElementVisible(el, win),
    );
    if (appRoots.length > 0) return appRoots[0]!;
    const promptBoxes = Array.from(doc.querySelectorAll<HTMLElement>("[data-promptbox]")).filter((el) =>
      isElementVisible(el, win),
    );
    return promptBoxes[0] ?? null;
  };

  const flushTap = (reason: "keyup" | "rollover" | "pointer") => {
    if (!hold || hold.started || hold.starting) return;
    const { root, inEditor, interactiveTapTarget } = hold;
    hold = null;
    clearHoldTimer();
    if (inEditor) {
      if (root.isConnected) {
        host.insertSpace(root);
      }
      return;
    }
    // Вне поля ввода короткий тап никогда не засоряет черновик пробелом;
    // если фокус стоял на обычной кнопке/переключателе и отпустили Пробел — кликаем её.
    if (reason === "keyup" && interactiveTapTarget && interactiveTapTarget.isConnected) {
      try {
        interactiveTapTarget.click();
      } catch {}
    }
  };

  const settleHold = () => {
    if (!hold) return;
    if (!hold.root.isConnected) {
      hold = null;
      clearHoldTimer();
      return;
    }
    if (hold.starting || !hold.started || !hold.released) return;
    const finish = hold.finish;
    const holdRoot = hold.root;
    hold = null;
    if (finish === "cancel") {
      host.cancelRecording(holdRoot);
    } else {
      void host.stopRecording({ forceSend: finish === "send" });
    }
  };

  const releaseHold = (finish: SpaceFinish) => {
    clearHoldTimer();
    if (!hold) return;
    if (!hold.started && !hold.starting) {
      hold = null;
      return;
    }
    hold.released = true;
    if (FINISH_RANK[finish] > FINISH_RANK[hold.finish]) {
      hold.finish = finish;
    }
    settleHold();
  };

  const settleRefocus = () => {
    const root = refocusRoot;
    if (!root) return;
    if (!root.isConnected) {
      refocusRoot = null;
      return;
    }
    const state = host.getSessionState(root);
    if (hold?.root === root || state === "recording" || state === "transcribing") return;
    if (isTextEntryElement(doc.activeElement)) {
      refocusRoot = null;
      return;
    }
    setTimeout(() => {
      const latestState = host.getSessionState(root);
      if (
        refocusRoot !== root ||
        !root.isConnected ||
        latestState === "recording" ||
        latestState === "transcribing" ||
        isTextEntryElement(doc.activeElement)
      ) {
        return;
      }
      refocusRoot = null;
      host.focusComposer(root);
    }, 0);
  };

  const resolveActiveRoot = (event: KeyboardEvent): HTMLElement | null => {
    const target = event.target && typeof (event.target as Element).closest === "function"
      ? (event.target as Element)
      : null;
    const direct = findComposerRoot(target);
    if (direct) return direct;
    if (target?.closest?.("#bb-voice-active-bar")) {
      return resolveUnfocusedComposerRoot() ?? doc.querySelector<HTMLElement>(COMPOSER_ROOT_SELECTOR);
    }
    if (!isTextEntryElement(target)) {
      return resolveUnfocusedComposerRoot();
    }
    return null;
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (doc.documentElement?.dataset?.bbVoiceHotkeyCapture === "1") return;
    if (event.isComposing || event.keyCode === 229) return;

    if (event.key === "Enter" && swallowedEnter) {
      consume(event);
      return;
    }

    if (hold && event.key === "Escape") {
      consume(event);
      releaseHold("cancel");
      settleRefocus();
      return;
    }

    if (
      hold &&
      (hold.started || hold.starting) &&
      event.key === "Enter" &&
      !event.shiftKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey
    ) {
      consume(event);
      swallowedEnter = true;
      refocusRoot = hold.root;
      const enterSend = host.spaceEnterSend?.() ?? true;
      releaseHold(enterSend ? "send" : "draft");
      return;
    }

    if (event.key === " " && swallowSpaceUp) {
      consume(event);
      return;
    }

    // Rollover при быстром наборе: Space ещё нажат (< delayMs), но уже нажата следующая клавиша.
    if (hold && !hold.started && !hold.starting && event.key !== " ") {
      flushTap("rollover");
    }

    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || blockedByOverlay()) {
      return;
    }

    const sessionState = host.getSessionState();

    if (event.key === " " && !event.repeat && !hold && host.holdSpaceEnabled() && sessionState === "idle") {
      const target = event.target && typeof (event.target as Element).closest === "function"
        ? (event.target as Element)
        : null;
      const editor = target?.closest<HTMLElement>(EDITOR_FIELD_SELECTOR) ?? null;
      const editorRoot = findComposerRoot(editor);

      let root: HTMLElement | null = null;
      let inEditor = false;
      let interactiveTapTarget: HTMLElement | null = null;

      if (editor && editorRoot) {
        if (!isElementVisible(editorRoot, win)) return;
        root = editorRoot;
        inEditor = true;
      } else if (host.holdSpaceAnywhere?.() ?? true) {
        // Чужие поля ввода, селекты и терминал не перехватываем.
        if (target?.closest?.(NON_COMPOSER_INPUT_SELECTOR)) return;
        root = resolveUnfocusedComposerRoot();
        if (!root) return;
        const interactive = target?.closest<HTMLElement>(INTERACTIVE_TAP_SELECTOR) ?? null;
        if (
          interactive &&
          !interactive.closest("#bb-voice-active-bar") &&
          !interactive.hasAttribute("data-promptbox-voice-trigger")
        ) {
          interactiveTapTarget = interactive;
        }
      } else {
        return;
      }

      consume(event);
      swallowSpaceUp = true;
      const currentHold = {
        root,
        inEditor,
        interactiveTapTarget,
        started: false,
        starting: false,
        released: false,
        finish: "draft" as SpaceFinish,
      };
      hold = currentHold;
      holdTimer = setTimeout(() => {
        holdTimer = undefined;
        if (hold !== currentHold) return;
        if (!isElementVisible(root!, win) || blockedByOverlay() || host.getSessionState(root) !== "idle") {
          flushTap("rollover");
          return;
        }
        if (currentHold.interactiveTapTarget && doc.activeElement === currentHold.interactiveTapTarget) {
          try {
            currentHold.interactiveTapTarget.blur();
          } catch {}
        }
        currentHold.starting = true;
        refocusRoot = root!;
        void host.startRecording(root!).then((started) => {
          if (hold !== currentHold) return;
          currentHold.starting = false;
          if (!started) {
            hold = null;
            settleRefocus();
            return;
          }
          currentHold.started = true;
          settleHold();
        });
      }, resolveDelayMs());
      return;
    }

    if (event.key !== "Enter" && event.key !== "Escape") return;

    const root = resolveActiveRoot(event);
    if (!root) return;
    const rootState = host.getSessionState(root);
    if (rootState !== "recording" && rootState !== "transcribing") return;

    if (event.key === "Escape") {
      consume(event);
      if (!event.repeat) {
        refocusRoot = root;
        host.cancelRecording(root);
        settleRefocus();
      }
      return;
    }

    // Enter во время активной записи или распознавания
    if (rootState === "recording") {
      consume(event);
      swallowedEnter = true;
      if (!event.repeat) {
        refocusRoot = root;
        void host.stopRecording({ forceSend: false });
      }
      return;
    }

    if (rootState === "transcribing") {
      // Всегда блокируем отправку неготового черновика, пока идёт распознавание.
      consume(event);
      swallowedEnter = true;
      if (!event.repeat && host.sendOnEnterDuringTranscription()) {
        host.requestSendAfterTranscription(root);
      }
    }
  };

  const onKeyUp = (event: KeyboardEvent) => {
    if (event.key === "Enter") {
      swallowedEnter = false;
    }
    if (event.key === " " && swallowSpaceUp) {
      consume(event);
      swallowSpaceUp = false;
      if (hold && (hold.started || hold.starting)) {
        releaseHold("draft");
      } else {
        flushTap("keyup");
      }
    }
  };

  const interrupt = () => {
    if (hold && (hold.started || hold.starting)) {
      refocusRoot = hold.root;
    }
    releaseHold("draft");
  };

  const onBlur = () => {
    swallowedEnter = false;
    swallowSpaceUp = false;
    if (hold && !hold.started && !hold.starting) {
      hold = null;
      clearHoldTimer();
      return;
    }
    interrupt();
  };

  const onFocusIn = (event: Event) => {
    const target = event.target && typeof (event.target as Element).closest === "function"
      ? (event.target as Element)
      : null;
    const root = findComposerRoot(target);
    if (root) lastActiveRoot = root;
  };

  const onPointerDown = (event: Event) => {
    const target = event.target && typeof (event.target as Element).closest === "function"
      ? (event.target as Element)
      : null;
    const root = findComposerRoot(target);
    if (root) lastActiveRoot = root;

    if (!hold) {
      refocusRoot = null;
    } else if (!hold.started && !hold.starting) {
      flushTap("pointer");
    } else {
      interrupt();
    }
  };

  const onVisibilityChange = () => {
    if (doc.hidden) onBlur();
  };

  win.addEventListener("keydown", onKeyDown, true);
  win.addEventListener("keyup", onKeyUp, true);
  doc.addEventListener("focusin", onFocusIn, true);
  doc.addEventListener("pointerdown", onPointerDown, true);
  doc.addEventListener("visibilitychange", onVisibilityChange);
  win.addEventListener("blur", onBlur);

  return {
    isHolding: () => Boolean(hold && !hold.released && (hold.started || hold.starting)),
    notifySessionStateChanged: () => {
      settleHold();
      settleRefocus();
    },
    dispose: () => {
      releaseHold("cancel");
      hold = null;
      refocusRoot = null;
      lastActiveRoot = null;
      clearHoldTimer();
      win.removeEventListener("keydown", onKeyDown, true);
      win.removeEventListener("keyup", onKeyUp, true);
      doc.removeEventListener("focusin", onFocusIn, true);
      doc.removeEventListener("pointerdown", onPointerDown, true);
      doc.removeEventListener("visibilitychange", onVisibilityChange);
      win.removeEventListener("blur", onBlur);
    },
  };
}
