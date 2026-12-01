import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { JSDOM } from "jsdom";
import type { PluginComposerApi } from "@get-bb/plugin-sdk/app";
import { manualImprovement } from "../src/frontend/manual-improvement.ts";
import { globalVoiceSession } from "../src/frontend/global-voice-session.ts";
import {
  composerRootOf,
  currentVoicePlace,
  resolveCurrentVoiceTarget,
  startVoiceRecordingIn,
} from "../src/frontend/voice-interceptor.ts";

function page(t: TestContext) {
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <header><h1>Main thread</h1></header>
      <div data-app-composer data-app-composer-role="primary" id="main">
        <div data-promptbox><div data-promptbox-action-row><button id="main-mic" aria-label="Voice input"></button></div></div>
      </div>
      <aside>
        <div data-app-composer data-app-composer-role="secondary" id="side">
          <div data-promptbox><div data-promptbox-action-row><button id="side-mic" aria-label="Voice input"></button></div></div>
        </div>
      </aside>
    </body></html>`,
    { url: "https://bb.test/threads/thr_main" },
  );
  const globals = { window: dom.window, document: dom.window.document, Node: dom.window.Node, Element: dom.window.Element };
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const composer = (threadId: string) => ({
    key: `composer-${threadId}`, scope: { kind: "thread", threadId }, selection: null,
    draft: { text: "", mentions: [], attachments: [] },
  }) as unknown as PluginComposerApi;
  const main = composer("thr_main");
  const side = composer("thr_side");
  const doc = dom.window.document;
  for (const [item, id] of [[main, "main"], [side, "side"]] as const) {
    manualImprovement.register(item);
    manualImprovement.bindRoot(item.key, doc.getElementById(id) as HTMLElement);
  }
  t.after(() => manualImprovement.dispose());
  return { doc, main, side };
}

test("the side chat's microphone records for the side chat, not for the page's thread", async (t) => {
  const { doc, side } = page(t);
  const sideRoot = composerRootOf(doc.getElementById("side-mic"));
  assert.equal(sideRoot?.id, "side");
  const target = resolveCurrentVoiceTarget(sideRoot);
  assert.equal(target.threadId, "thr_side");
  assert.equal(target.threadTitle, "");
  assert.deepEqual(currentVoicePlace(sideRoot), { composerKey: "composer-thr_side", scopeKey: "thread:thr_side" });

  const started: Array<{ threadId?: string; composer?: PluginComposerApi }> = [];
  t.mock.method(globalVoiceSession, "startRecording", async (voiceTarget: { threadId?: string }, composer?: PluginComposerApi) => {
    started.push({ threadId: voiceTarget.threadId, composer });
    return true;
  });
  assert.equal(await startVoiceRecordingIn(sideRoot), true);
  assert.equal(started[0]!.threadId, "thr_side");
  assert.equal(started[0]!.composer, side);
});

test("the page's own microphone still records for the page's thread", (t) => {
  const { doc } = page(t);
  const mainRoot = composerRootOf(doc.getElementById("main-mic"));
  const target = resolveCurrentVoiceTarget(mainRoot);
  assert.equal(target.threadId, "thr_main");
  assert.equal(target.threadTitle, "Main thread");
});
