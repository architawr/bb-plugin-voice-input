import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { JSDOM } from "jsdom";
import { mountSpaceAndEnterDictation } from "../src/frontend/space-hold.ts";

function setupDom(
  t: TestContext,
  options: {
    holdSpace?: boolean;
    holdSpaceAnywhere?: boolean;
    spaceEnterSend?: boolean;
    enterDuringTranscription?: boolean;
    holdDelayMs?: number;
  } = {},
) {
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <input id="search" type="text" />
      <button id="sidebar-btn" type="button">Thread Row</button>
      <div data-app-composer>
        <div data-promptbox>
          <textarea id="editor"></textarea>
        </div>
      </div>
    </body></html>`,
    { url: "https://bb.test/threads/thr_1" },
  );
  const { window } = dom;
  const { document } = window;
  const composerRoot = document.querySelector<HTMLElement>("[data-app-composer]")!;
  const editor = document.getElementById("editor") as HTMLTextAreaElement;
  const searchInput = document.getElementById("search") as HTMLInputElement;
  const sidebarBtn = document.getElementById("sidebar-btn") as HTMLButtonElement;

  for (const el of [composerRoot, editor, searchInput, sidebarBtn]) {
    el.getClientRects = () => [{ width: 100, height: 30 } as DOMRect] as unknown as DOMRectList;
  }

  let state: "idle" | "recording" | "transcribing" | "error" = "idle";
  let holdSpace = options.holdSpace ?? true;
  let holdAnywhere = options.holdSpaceAnywhere ?? true;
  let spaceEnterSend = options.spaceEnterSend ?? true;
  let enterSends = options.sendOnEnterDuringTranscription ?? true;
  const events: string[] = [];
  let pendingStartResolve: ((ok: boolean) => void) | null = null;
  let asyncStart = false;

  sidebarBtn.addEventListener("click", () => {
    events.push("sidebar-click");
  });

  const controller = mountSpaceAndEnterDictation({
    doc: document,
    win: window as unknown as Window,
    holdDelayMs: options.holdDelayMs ?? 35,
    holdSpaceEnabled: () => holdSpace,
    holdSpaceAnywhere: () => holdAnywhere,
    spaceEnterSend: () => spaceEnterSend,
    sendOnEnterDuringTranscription: () => enterSends,
    getSessionState: () => state,
    startRecording: async () => {
      events.push("start");
      if (asyncStart) {
        return await new Promise<boolean>((resolve) => {
          pendingStartResolve = (ok) => {
            if (ok) state = "recording";
            resolve(ok);
          };
        });
      }
      state = "recording";
      return true;
    },
    stopRecording: ({ forceSend } = {}) => {
      events.push(forceSend ? "stop:send" : "stop:draft");
      state = "transcribing";
    },
    requestSendAfterTranscription: () => {
      events.push("arm:send");
      return true;
    },
    cancelRecording: () => {
      events.push("cancel");
      state = "idle";
    },
    insertSpace: () => {
      events.push("space");
      editor.value += " ";
    },
    focusComposer: () => {
      events.push("focus");
      editor.focus();
    },
  });

  t.after(() => {
    controller.dispose();
    window.close();
  });

  const key = (type: "keydown" | "keyup", keyValue: string, target: EventTarget = editor, extra: Partial<KeyboardEventInit> = {}) => {
    const ev = new window.KeyboardEvent(type, {
      key: keyValue,
      code: keyValue === " " ? "Space" : keyValue,
      bubbles: true,
      cancelable: true,
      ...extra,
    });
    target.dispatchEvent(ev);
    return ev;
  };

  return {
    window,
    document,
    editor,
    searchInput,
    sidebarBtn,
    composerRoot,
    events,
    controller,
    key,
    setState: (next: typeof state) => {
      state = next;
      controller.notifySessionStateChanged();
    },
    setAsyncStart: (enabled: boolean) => {
      asyncStart = enabled;
    },
    resolveStart: (ok: boolean) => {
      pendingStartResolve?.(ok);
      pendingStartResolve = null;
    },
    setFlags: (next: { holdSpace?: boolean; holdAnywhere?: boolean; spaceEnterSend?: boolean; enterSends?: boolean }) => {
      if (next.holdSpace !== undefined) holdSpace = next.holdSpace;
      if (next.holdAnywhere !== undefined) holdAnywhere = next.holdAnywhere;
      if (next.spaceEnterSend !== undefined) spaceEnterSend = next.spaceEnterSend;
      if (next.enterSends !== undefined) enterSends = next.enterSends;
    },
  };
}

test("short Space tap inserts a single space without starting dictation", async (t) => {
  const h = setupDom(t, { holdDelayMs: 60 });
  const down = h.key("keydown", " ");
  assert.equal(down.defaultPrevented, true);
  h.key("keyup", " ");
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(h.events, ["space"]);
  assert.equal(h.editor.value, " ");
});

test("rollover typing flushes space before the next character and does not double-insert on Space keyup", async (t) => {
  const h = setupDom(t, { holdDelayMs: 80 });
  h.editor.value = "hi";
  h.key("keydown", " ");
  const nextChar = h.key("keydown", "a");
  assert.equal(nextChar.defaultPrevented, false);
  assert.equal(h.editor.value, "hi ");
  h.editor.value += "a";
  h.key("keyup", " ");
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(h.events, ["space"]);
  assert.equal(h.editor.value, "hi a");
});

test("holding Space starts recording, suppresses silence stop, and releasing stops into draft", async (t) => {
  const h = setupDom(t, { holdDelayMs: 25 });
  h.key("keydown", " ");
  await new Promise((r) => setTimeout(r, 45));
  assert.equal(h.controller.isHolding(), true);
  assert.deepEqual(h.events, ["start"]);
  h.key("keyup", " ");
  assert.equal(h.controller.isHolding(), false);
  assert.deepEqual(h.events, ["start", "stop:draft"]);
  h.document.body.focus();
  h.setState("idle");
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(h.events, ["start", "stop:draft", "focus"]);
});

test("Enter while holding Space stops recording and forces immediate send (including async mic start)", async (t) => {
  const h = setupDom(t, { holdDelayMs: 20 });
  h.setAsyncStart(true);
  h.key("keydown", " ");
  await new Promise((r) => setTimeout(r, 35));
  assert.deepEqual(h.events, ["start"]);
  const enterDown = h.key("keydown", "Enter");
  assert.equal(enterDown.defaultPrevented, true);
  h.key("keyup", " ");
  h.key("keyup", "Enter");
  // Mic permission finishes slightly after Enter + Space release: send must still win!
  h.resolveStart(true);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(h.events, ["start", "stop:send"]);
});

test("Enter during transcribing swallows Enter and arms send-after-transcription when enabled", async (t) => {
  const h = setupDom(t, { enterDuringTranscription: true });
  h.setState("transcribing");
  const enter = h.key("keydown", "Enter");
  assert.equal(enter.defaultPrevented, true);
  assert.deepEqual(h.events, ["arm:send"]);

  h.events.length = 0;
  h.setFlags({ enterSends: false });
  const enterDisabled = h.key("keydown", "Enter");
  assert.equal(enterDisabled.defaultPrevented, true);
  assert.deepEqual(h.events, []);
});

test("Escape cancels recording or transcription", async (t) => {
  const h = setupDom(t);
  h.setState("transcribing");
  const esc = h.key("keydown", "Escape");
  assert.equal(esc.defaultPrevented, true);
  assert.deepEqual(h.events, ["cancel"]);
});

test("holding Space when unfocused starts dictation without polluting draft on short tap or hijacking other inputs", async (t) => {
  const h = setupDom(t, { holdDelayMs: 25, holdSpaceAnywhere: true });

  // 1. Typing Space in another input (#search) is untouched
  const inSearch = h.key("keydown", " ", h.searchInput);
  assert.equal(inSearch.defaultPrevented, false);

  // 2. Short tap on document.body does NOT insert space into composer draft
  const shortDown = h.key("keydown", " ", h.document.body);
  assert.equal(shortDown.defaultPrevented, true);
  h.key("keyup", " ", h.document.body);
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(h.events, []);
  assert.equal(h.editor.value, "");

  // 3. Short tap on a focused button triggers click, while holding starts dictation without clicking
  h.sidebarBtn.focus();
  h.key("keydown", " ", h.sidebarBtn);
  h.key("keyup", " ", h.sidebarBtn);
  assert.deepEqual(h.events, ["sidebar-click"]);

  h.events.length = 0;
  h.sidebarBtn.focus();
  h.key("keydown", " ", h.sidebarBtn);
  await new Promise((r) => setTimeout(r, 45));
  assert.deepEqual(h.events, ["start"]);
  h.key("keyup", " ", h.document.body);
  assert.deepEqual(h.events, ["start", "stop:draft"]);

  // 4. Disabling holdSpaceAnywhere ignores unfocused Space
  h.events.length = 0;
  h.setState("idle");
  h.setFlags({ holdAnywhere: false });
  const ignored = h.key("keydown", " ", h.document.body);
  assert.equal(ignored.defaultPrevented, false);
});

test("spaceEnterSend=false finishes recording into draft instead of forcing send", async (t) => {
  const h = setupDom(t, { holdDelayMs: 20, spaceEnterSend: false });
  h.key("keydown", " ");
  await new Promise((r) => setTimeout(r, 35));
  h.key("keydown", "Enter");
  h.key("keyup", " ");
  h.key("keyup", "Enter");
  assert.deepEqual(h.events, ["start", "stop:draft"]);
});

test("holding Space in a chat whose previous recording is still transcribing does not start a new one", async (t) => {
  const h = setupDom(t, { holdDelayMs: 25 });
  h.setState("transcribing");
  const down = h.key("keydown", " ");
  assert.equal(down.defaultPrevented, false);
  await new Promise((r) => setTimeout(r, 45));
  h.key("keyup", " ");
  assert.deepEqual(h.events, []);
});
