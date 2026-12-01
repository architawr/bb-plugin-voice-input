import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { JSDOM } from "jsdom";
import type { PluginComposerApi } from "@get-bb/plugin-sdk/app";
import { manualImprovement } from "../src/frontend/manual-improvement.ts";
import { globalVoiceSession, type TranscriptionJobView } from "../src/frontend/global-voice-session.ts";
import { mountVoiceInputInterceptor } from "../src/frontend/voice-interceptor.ts";

const composerHtml = (id: string, role: string) => `
  <div data-app-composer data-app-composer-role="${role}" id="${id}">
    <div data-promptbox><div data-promptbox-main></div><div data-promptbox-action-row>
      <button id="${id}-mic" aria-label="Voice input"></button>
    </div></div>
  </div>`;

function page(t: TestContext) {
  const dom = new JSDOM(
    `<!doctype html><html lang="en"><body><header><h1>Main</h1></header>${composerHtml("main", "primary")}<aside>${composerHtml("side", "secondary")}</aside></body></html>`,
    { url: "https://bb.test/threads/thr_main", pretendToBeVisual: true },
  );
  const win = dom.window as unknown as Window & typeof globalThis;
  win.Element.prototype.getClientRects = function () { return [{ width: 10, height: 10 }] as unknown as DOMRectList; };
  win.HTMLCanvasElement.prototype.getContext = () => null;
  const globals: Record<string, unknown> = {
    window: win, document: win.document, Node: win.Node, Element: win.Element, HTMLElement: win.HTMLElement,
    MutationObserver: win.MutationObserver, CustomEvent: win.CustomEvent, PopStateEvent: win.PopStateEvent,
    requestAnimationFrame: win.requestAnimationFrame.bind(win), cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
    fetch: async () => new Response("{}", { headers: { "content-type": "application/json" } }),
  };
  // One hook, run last-in-first-out: the interceptor and its timers go before the DOM globals.
  const cleanups: Array<() => void> = [];
  t.after(() => { for (const cleanup of cleanups.reverse()) cleanup(); });
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
    cleanups.push(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const composer = (threadId: string) => ({
    key: `composer-${threadId}`, scope: { kind: "thread", threadId }, selection: null,
    draft: { text: "", mentions: [], attachments: [] },
  }) as unknown as PluginComposerApi;
  for (const [threadId, id] of [["thr_main", "main"], ["thr_side", "side"]] as const) {
    const item = composer(threadId);
    manualImprovement.register(item);
    manualImprovement.bindRoot(item.key, win.document.getElementById(id) as HTMLElement);
  }
  const controller = new win.AbortController();
  const dispose = mountVoiceInputInterceptor({ signal: controller.signal });
  const session = globalVoiceSession as unknown as { updateSnapshot(patch: object): void };
  cleanups.push(() => {
    session.updateSnapshot({ state: "idle", target: null, jobs: [] });
    controller.abort();
    dispose();
    manualImprovement.dispose();
    win.close();
  });
  const job = (threadId: string, sendPending = false): TranscriptionJobView => ({
    id: Math.random(), scopeKey: `thread:${threadId}`, composerKey: `composer-${threadId}`, target: null, sendPending,
  });
  const bars = (id: string) => win.document.getElementById(id)!.querySelectorAll("#bb-voice-active-bar, .bb-voice-transcribing-bar").length;
  return { win, doc: win.document, session, job, bars };
}

test("pressing the side chat's microphone opens the recording bar in the side chat only", async (t) => {
  const { doc, session, bars } = page(t);
  const started: string[] = [];
  t.mock.method(globalVoiceSession, "startRecording", async (target: { threadId?: string }) => {
    started.push(target.threadId ?? "");
    session.updateSnapshot({ state: "recording", target });
    return true;
  });
  doc.getElementById("side-mic")!.dispatchEvent(new doc.defaultView!.Event("pointerdown", { bubbles: true, cancelable: true }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(started, ["thr_side"]);
  assert.equal(bars("side"), 1);
  assert.equal(bars("main"), 0);
});

test("a transcription shows its bar in its own composer; the other composer stays free", (t) => {
  const { session, job, doc, bars } = page(t);
  session.updateSnapshot({ state: "idle", target: null, jobs: [job("thr_side", true)] });
  assert.equal(bars("side"), 1);
  assert.equal(bars("main"), 0);
  assert.match(doc.getElementById("side")!.textContent ?? "", /Transcribing and sending/);

  session.updateSnapshot({ jobs: [job("thr_side"), job("thr_main")] });
  assert.equal(bars("side"), 1);
  assert.equal(bars("main"), 1);

  session.updateSnapshot({ jobs: [] });
  assert.equal(bars("side"), 0);
  assert.equal(bars("main"), 0);
});

test("tapping the Send button while transcribing queues send-after-transcription on mobile and desktop", (t) => {
  const { session, job, doc } = page(t);
  let requested: unknown = null;
  t.mock.method(globalVoiceSession, "requestSendAfterTranscription", (place?: unknown) => {
    requested = place;
    session.updateSnapshot({ jobs: [job("thr_main", true)] });
    return true;
  });

  session.updateSnapshot({ state: "idle", target: null, jobs: [job("thr_main", false)] });
  const sendBtn = doc.getElementById("main")!.querySelector<HTMLButtonElement>('[data-voice-send-btn="ready"]');
  assert.ok(sendBtn, "Send button should be visible and enabled while transcribing");
  assert.equal(sendBtn.disabled, false);

  sendBtn.dispatchEvent(new doc.defaultView!.Event("pointerdown", { bubbles: true, cancelable: true }));
  assert.ok(requested, "Tapping Send should call requestSendAfterTranscription");
  assert.match(doc.getElementById("main")!.textContent ?? "", /Transcribing and sending/);

  const queuedBtn = doc.getElementById("main")!.querySelector<HTMLButtonElement>('[data-voice-send-btn="queued"]');
  assert.ok(queuedBtn, "Send button should switch to queued state");
  assert.equal(queuedBtn.disabled, true);
});

test("tapping the Send button on a secondary chat's transcribing bar queues send for that chat", (t) => {
  const { session, job, doc } = page(t);
  const requestedPlaces: Array<{ composerKey?: string | null; scopeKey: string }> = [];
  t.mock.method(globalVoiceSession, "requestSendAfterTranscription", (place?: { composerKey?: string | null; scopeKey: string }) => {
    if (place) requestedPlaces.push(place);
    return true;
  });

  session.updateSnapshot({ state: "idle", target: null, jobs: [job("thr_main", false), job("thr_side", false)] });
  const sideSendBtn = doc.getElementById("side")!.querySelector<HTMLButtonElement>('[data-voice-send-btn="ready"]');
  assert.ok(sideSendBtn, "Secondary transcribing bar should have a clickable Send button");

  sideSendBtn.dispatchEvent(new doc.defaultView!.Event("pointerdown", { bubbles: true, cancelable: true }));
  assert.equal(requestedPlaces.length, 1);
  assert.equal(requestedPlaces[0]?.scopeKey, "thread:thr_side");
});
