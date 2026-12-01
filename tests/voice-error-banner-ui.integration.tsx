import { registerHooks } from "node:module";
registerHooks({ load(url, context, nextLoad) {
  if (url.endsWith(".css")) return { format: "module", source: "", shortCircuit: true };
  return nextLoad(url, context);
} });
import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html lang='en'><body></body></html>", { url: "https://bb.test/threads/thr_err_ui" });
for (const name of ["window", "document", "navigator", "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement", "MutationObserver", "Node", "NodeFilter", "Event", "CustomEvent", "StorageEvent", "PopStateEvent"]) {
  Object.defineProperty(globalThis, name, { value: (dom.window as any)[name], configurable: true });
}
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { value: true, writable: true });

const React = await import("react");
const { act, fireEvent, cleanup } = await import("@testing-library/react");
const { renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { VoiceErrorBanner } = await import("../src/frontend/voice-error-banner.tsx");
const { globalVoiceSession } = await import("../src/frontend/global-voice-session.ts");

test("VoiceErrorBanner shows failed recording details and wires Retry, Download, and Dismiss", async (t) => {
  const session = globalVoiceSession as unknown as { updateSnapshot(patch: object): void };
  t.after(() => {
    cleanup();
    session.updateSnapshot({ state: "idle", target: null, jobs: [], failedJobs: [] });
  });

  let retriedId: number | null = null;
  let downloadedId: number | null = null;
  let dismissedId: number | null = null;
  t.mock.method(globalVoiceSession, "retryFailedTranscription", async (id: number) => {
    retriedId = id;
    return true;
  });
  t.mock.method(globalVoiceSession, "downloadFailedTranscription", (id: number) => {
    downloadedId = id;
    return true;
  });
  t.mock.method(globalVoiceSession, "dismissFailedTranscription", (id: number) => {
    dismissedId = id;
    session.updateSnapshot({ failedJobs: [] });
  });

  const slot = renderSlot({ component: VoiceErrorBanner }, {}, {
    pluginId: "voice-input",
    composer: { text: "", scope: { kind: "thread", threadId: "thr_err_ui" } },
  });

  assert.equal(slot.queryByRole("alert"), null);

  await act(async () => {
    session.updateSnapshot({
      failedJobs: [
        {
          id: 42,
          scopeKey: "thread:thr_err_ui",
          composerKey: null,
          target: { kind: "thread", threadId: "thr_err_ui" },
          error: "Groq: HTTP 429 Too Many Requests",
          durationMs: 18_000,
          sizeBytes: 145_408,
          filename: "recording.webm",
          mimeType: "audio/webm",
          createdAt: Date.now(),
          sendPending: true,
        },
      ],
    });
  });

  const alert = slot.getByRole("alert");
  assert.match(alert.textContent ?? "", /Could not transcribe recording/);
  assert.match(alert.textContent ?? "", /Groq: HTTP 429 Too Many Requests/);
  assert.match(alert.textContent ?? "", /0:18 · 142 KB/);
  assert.match(alert.textContent ?? "", /Will send after retry/);

  await act(async () => {
    fireEvent.click(slot.getByRole("button", { name: "Download" }));
  });
  assert.equal(downloadedId, 42);
  assert.ok(slot.getByRole("button", { name: "Saved" }));

  await act(async () => {
    fireEvent.click(slot.getByRole("button", { name: "Retry" }));
  });
  assert.equal(retriedId, 42);

  await act(async () => {
    fireEvent.click(slot.getByRole("button", { name: "Dismiss" }));
  });
  assert.equal(dismissedId, 42);
  assert.equal(slot.queryByRole("alert"), null);
});
