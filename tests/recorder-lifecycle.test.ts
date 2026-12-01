import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { PluginComposerApi } from "@get-bb/plugin-sdk/app";
import { GlobalVoiceSession, type TranscribeFunction } from "../src/frontend/global-voice-session.ts";
import { DEFAULT_DICTATION_BEHAVIOR } from "../src/frontend/dictation-behavior.ts";
import type { ThreadSendRequest } from "../src/frontend/background-send.ts";
import { publishDictationSettings, resetDictationSettings } from "../src/frontend/dictation-settings.ts";
import { manualImprovement } from "../src/frontend/manual-improvement.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function stream() {
  const track = { stops: 0, stop() { this.stops += 1; } };
  return { track, getTracks: () => [track] };
}

function browser(t: TestContext, getUserMedia: () => Promise<ReturnType<typeof stream>> = async () => stream()) {
  let now = 1_000;
  const recorders: Recorder[] = [];
  class Recorder {
    static isTypeSupported() { return true; }
    state = "inactive";
    mimeType = "audio/webm;codecs=opus";
    stops = 0;
    ondataavailable: ((event: { data: Blob }) => void) | null = null;
    onerror: (() => void) | null = null;
    onstop: (() => void) | null = null;
    constructor() { recorders.push(this); }
    start() { this.state = "recording"; }
    emit(value: string) { this.ondataavailable?.({ data: new Blob([value]) }); }
    stop() {
      this.stops += 1;
      this.state = "inactive";
      this.emit("-final");
      this.onstop?.();
    }
  }
  class Reader {
    result = "";
    onloadend: (() => void) | null = null;
    onerror = null;
    readAsDataURL(blob: Blob) {
      void blob.arrayBuffer().then((bytes) => {
        this.result = `data:${blob.type};base64,${Buffer.from(bytes).toString("base64")}`;
        this.onloadend?.();
      });
    }
  }
  const globals: Record<string, unknown> = {
    MediaRecorder: Recorder,
    FileReader: Reader,
    navigator: { mediaDevices: { getUserMedia } },
    window: { setInterval: () => 1, clearInterval() {} },
    document: { visibilityState: "hidden", documentElement: { lang: "en" } },
  };
  const session = new GlobalVoiceSession();
  t.after(() => session.cancelRecording());
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  t.mock.method(Date, "now", () => now);
  const payloads: Array<Parameters<TranscribeFunction>[0]> = [];
  session.setTranscribeFn(async (input) => {
    payloads.push(input);
    return { ok: false, text: "", error: null };
  });
  return { session, recorders, payloads, advance: () => { now += 1_000; } };
}

test("cancel stops the recorder and microphone tracks", async (t) => {
  const audio = stream();
  const { session, recorders } = browser(t, async () => audio);
  assert.equal(await session.startRecording({ kind: "new-thread" }), true);
  session.cancelRecording();
  assert.equal(recorders[0]!.stops, 1);
  assert.equal(recorders[0]!.state, "inactive");
  assert.equal(recorders[0]!.ondataavailable, null);
  assert.equal(recorders[0]!.onerror, null);
  assert.equal(recorders[0]!.onstop, null);
  assert.equal(audio.track.stops, 1);
  assert.equal(session.getSnapshot().state, "idle");
});

test("late data from a cancelled recorder cannot contaminate the next recording", async (t) => {
  const { session, recorders, payloads, advance } = browser(t);
  await session.startRecording({ kind: "new-thread" });
  const oldData = recorders[0]!.ondataavailable!;
  session.cancelRecording();
  await session.startRecording({ kind: "new-thread" });
  oldData({ data: new Blob(["OLD-STREAM"]) });
  recorders[1]!.emit("WEBM-HEADER-new");
  advance();
  await session.stopAndTranscribe();
  assert.equal(Buffer.from(payloads[0]!.audioBase64, "base64").toString(), "WEBM-HEADER-new-final");
});

test("late data and error callbacks from a cancelled recorder cannot affect the next recording", async (t) => {
  const { session, recorders, payloads, advance } = browser(t);
  await session.startRecording({ kind: "new-thread" });
  const oldData = recorders[0]!.ondataavailable!;
  const oldError = recorders[0]!.onerror!;
  session.cancelRecording();
  await session.startRecording({ kind: "new-thread" });
  oldData({ data: new Blob(["OLD-STREAM"]) });
  oldError();
  assert.equal(session.getSnapshot().state, "recording");
  recorders[1]!.emit("WEBM-HEADER-new");
  advance();
  await session.stopAndTranscribe();
  assert.equal(payloads.length, 1);
  assert.equal(Buffer.from(payloads[0]!.audioBase64, "base64").toString(), "WEBM-HEADER-new-final");
});

test("cancelling pending microphone access releases its stream without starting an old recorder", async (t) => {
  const first = deferred<ReturnType<typeof stream>>();
  const second = deferred<ReturnType<typeof stream>>();
  const requests = [first, second];
  const { session, recorders } = browser(t, () => requests.shift()!.promise);
  const startOld = session.startRecording({ kind: "new-thread" });
  session.cancelRecording();
  const startNew = session.startRecording({ kind: "new-thread" });
  const oldStream = stream();
  first.resolve(oldStream);
  assert.equal(await startOld, false);
  assert.equal(oldStream.track.stops, 1);
  assert.equal(recorders.length, 0);
  second.resolve(stream());
  assert.equal(await startNew, true);
  assert.equal(recorders.length, 1);
  assert.equal(session.getSnapshot().state, "recording");
});

test("a rejected old microphone request does not stop a new recording", async (t) => {
  const first = deferred<ReturnType<typeof stream>>();
  let calls = 0;
  const { session, recorders } = browser(t, () => calls++ === 0 ? first.promise : Promise.resolve(stream()));
  const startOld = session.startRecording({ kind: "new-thread" });
  session.cancelRecording();
  assert.equal(await session.startRecording({ kind: "new-thread" }), true);
  first.reject(new Error("Old request failed"));
  assert.equal(await startOld, false);
  assert.equal(session.getSnapshot().state, "recording");
  assert.equal(recorders[0]!.state, "recording");
});

test("normal stop preserves the final audio chunk and isolates consecutive recordings", async (t) => {
  const { session, recorders, payloads, advance } = browser(t);
  for (let i = 0; i < 2; i += 1) {
    await session.startRecording({ kind: "new-thread" });
    recorders[i]!.emit(`WEBM-HEADER-${i}`);
    advance();
    await session.stopAndTranscribe();
    assert.equal(recorders[i]!.stops, 1);
    assert.equal(session.getSnapshot().state, "idle");
  }
  assert.deepEqual(payloads.map((input) => Buffer.from(input.audioBase64, "base64").toString()), [
    "WEBM-HEADER-0-final",
    "WEBM-HEADER-1-final",
  ]);
});

test("cancelled transcription results cannot reset a newer recording", async (t) => {
  const { session, recorders, advance } = browser(t);
  const result = deferred<{ ok: boolean; text: string; error: string | null }>();
  const requested = deferred<void>();
  session.setTranscribeFn(async () => {
    requested.resolve();
    return await result.promise;
  });
  await session.startRecording({ kind: "new-thread" });
  recorders[0]!.emit("WEBM-HEADER-old");
  advance();
  const transcribing = session.stopAndTranscribe();
  await requested.promise;
  session.cancelRecording();
  await session.startRecording({ kind: "new-thread" });
  result.resolve({ ok: false, text: "", error: null });
  await transcribing;
  assert.equal(session.getSnapshot().state, "recording");
  assert.equal(recorders[1]!.state, "recording");
});

test("a late transcription rejection cannot reset a newer recording", async (t) => {
  const { session, recorders, advance } = browser(t);
  const result = deferred<{ ok: boolean; text: string; error: string | null }>();
  const requested = deferred<void>();
  session.setTranscribeFn(async () => {
    requested.resolve();
    return await result.promise;
  });
  await session.startRecording({ kind: "new-thread" });
  recorders[0]!.emit("WEBM-HEADER-old");
  advance();
  const transcribing = session.stopAndTranscribe();
  await requested.promise;
  session.cancelRecording();
  await session.startRecording({ kind: "new-thread" });
  result.reject(new Error("Old transcription failed"));
  await transcribing;
  assert.equal(session.getSnapshot().state, "recording");
  assert.equal(recorders[1]!.state, "recording");
});

test("a late wake lock is released instead of replacing the next recording's lock", async (t) => {
  const { session } = browser(t);
  const first = deferred<{ release: () => Promise<void> }>();
  const second = deferred<{ release: () => Promise<void> }>();
  const locks = [first, second];
  Object.assign(navigator, { wakeLock: { request: () => locks.shift()!.promise } });
  Object.assign(document, { visibilityState: "visible" });
  await session.startRecording({ kind: "new-thread" });
  session.cancelRecording();
  await session.startRecording({ kind: "new-thread" });
  let oldReleases = 0;
  let newReleases = 0;
  second.resolve({ release: async () => { newReleases += 1; } });
  await second.promise;
  first.resolve({ release: async () => { oldReleases += 1; } });
  await first.promise;
  assert.equal(oldReleases, 1);
  assert.equal(newReleases, 0);
  session.cancelRecording();
  assert.equal(newReleases, 1);
});

test("forceSend and requestSendAfterTranscription submit even in intent AI mode, unless cancelled", async (t) => {
  const { session, recorders, advance } = browser(t);
  Object.assign(window, { location: { pathname: "/threads/thr_send", search: "", hash: "" } });
  publishDictationSettings({ aiPassEnabled: true, aiPassTrigger: "automatic", aiPassMode: "intent" });
  t.after(() => {
    resetDictationSettings();
    manualImprovement.dispose();
  });

  let draft = { text: "Prefix.", mentions: [], attachments: [] as any[] };
  const sent: string[] = [];
  const composer = {
    key: "composer-send",
    scope: { kind: "thread", threadId: "thr_send" },
    selection: null,
    get draft() { return draft; },
    isSubmitting: false,
    isSubmittingBlocked: false,
    replace(next: any) { draft = typeof next === "function" ? next(draft) : next; },
    async submit() { sent.push(draft.text); draft = { ...draft, text: "" }; },
  } as unknown as PluginComposerApi;
  manualImprovement.register(composer);

  // 1) requestSendAfterTranscription armed while transcription is in flight
  const inflight = deferred<{ ok: boolean; text: string; error: string | null }>();
  const startedReq = deferred<void>();
  session.setTranscribeFn(async () => {
    startedReq.resolve();
    return await inflight.promise;
  });

  await session.startRecording({ kind: "thread", threadId: "thr_send" }, composer);
  recorders[0]!.emit("WEBM-1");
  advance();
  const job1 = session.stopAndTranscribe();
  await startedReq.promise;
  assert.equal(session.getSnapshot().state, "idle");
  assert.equal(session.getSnapshot().jobs.length, 1);
  assert.equal(session.requestSendAfterTranscription({ composerKey: "composer-send", scopeKey: "thread:thr_send" }), true);
  assert.equal(session.getSnapshot().jobs[0]!.sendPending, true);
  inflight.resolve({ ok: true, text: "готово", error: null });
  await job1;
  assert.deepEqual(sent, ["Prefix. готово"]);

  // 2) explicit forceSend: true (Enter while holding Space)
  session.setTranscribeFn(async () => ({ ok: true, text: "сразу отправь", error: null }));
  await session.startRecording({ kind: "thread", threadId: "thr_send" }, composer);
  recorders[1]!.emit("WEBM-2");
  advance();
  await session.stopAndTranscribe({ forceSend: true });
  assert.deepEqual(sent, ["Prefix. готово", "сразу отправь"]);
});

type Result = { ok: boolean; text: string; error: string | null };
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

function threadComposer(threadId: string, text = "", attachments: any[] = [], selection: unknown = null) {
  let draft = { text, mentions: [] as any[], attachments };
  const sent: string[] = [];
  const composer = {
    key: `composer-${threadId}`,
    scope: { kind: "thread", threadId },
    selection,
    get draft() { return draft; },
    isSubmitting: false,
    isSubmittingBlocked: false,
    replace(next: any) { draft = { attachments: draft.attachments, ...(typeof next === "function" ? next(draft) : next) }; },
    async submit() { sent.push(draft.text); draft = { ...draft, text: "" }; },
  } as unknown as PluginComposerApi;
  return { composer, sent };
}

function onRoute(t: TestContext, pathname: string) {
  const location = { pathname, search: "", hash: "" };
  Object.assign(window, { location });
  publishDictationSettings({});
  t.after(() => {
    resetDictationSettings();
    manualImprovement.dispose();
  });
  return location;
}

/** Transcriptions answer when the test says so, keyed by thread. */
function heldTranscriptions(session: GlobalVoiceSession) {
  const pending: Array<{ threadId: string; result: ReturnType<typeof deferred<Result>> }> = [];
  session.setTranscribeFn(async (input) => {
    const result = deferred<Result>();
    pending.push({ threadId: input.threadId!, result });
    return await result.promise;
  });
  return pending;
}

/** Record into a thread's composer and stop; `done` settles once the text is delivered. */
async function record(
  session: GlobalVoiceSession, recorders: unknown[], advance: () => void,
  threadId: string, composer: PluginComposerApi, options?: { forceSend?: boolean },
): Promise<{ done: Promise<void> }> {
  assert.equal(await session.startRecording({ kind: "thread", threadId, threadTitle: threadId }, composer), true);
  (recorders.at(-1) as { emit: (value: string) => void }).emit(`WEBM-${threadId}`);
  advance();
  const done = session.stopAndTranscribe(options);
  await tick();
  return { done };
}

test("a new recording starts while the previous one is still being transcribed, and both land in their own chats", async (t) => {
  const { session, recorders, advance } = browser(t);
  const location = onRoute(t, "/threads/thr_b");
  const a = threadComposer("thr_a");
  const b = threadComposer("thr_b");
  manualImprovement.register(b.composer);
  const pending = heldTranscriptions(session);

  const jobA = await record(session, recorders, advance, "thr_a", a.composer);
  assert.equal(session.getSnapshot().state, "idle");
  const jobB = await record(session, recorders, advance, "thr_b", b.composer);
  assert.deepEqual(session.getSnapshot().jobs.map((job) => job.scopeKey), ["thread:thr_a", "thread:thr_b"]);

  pending[1]!.result.resolve({ ok: true, text: "для B", error: null });
  await jobB.done;
  assert.equal(b.composer.draft.text, "для B");
  pending[0]!.result.resolve({ ok: true, text: "для A", error: null });
  await jobA.done;

  assert.equal(a.composer.draft.text, "для A");
  assert.equal(location.pathname, "/threads/thr_b");
  assert.deepEqual(session.getSnapshot().jobs, []);
});

test("one chat: no new recording until its previous one is transcribed; other chats are free", async (t) => {
  const { session, recorders, advance } = browser(t);
  onRoute(t, "/threads/thr_a");
  const a = threadComposer("thr_a");
  const b = threadComposer("thr_b");
  manualImprovement.register(a.composer);
  const pending = heldTranscriptions(session);

  const first = await record(session, recorders, advance, "thr_a", a.composer);
  assert.equal(await session.startRecording({ kind: "thread", threadId: "thr_a" }, a.composer), false);
  assert.equal(session.getSnapshot().state, "idle");
  assert.equal(recorders.length, 1);

  const other = await record(session, recorders, advance, "thr_b", b.composer);
  assert.deepEqual(session.getSnapshot().jobs.map((job) => job.scopeKey), ["thread:thr_a", "thread:thr_b"]);

  pending[0]!.result.resolve({ ok: true, text: "первое", error: null });
  await first.done;
  const second = await record(session, recorders, advance, "thr_a", a.composer);
  pending[2]!.result.resolve({ ok: true, text: "второе", error: null });
  pending[1]!.result.resolve({ ok: true, text: "для B", error: null });
  await Promise.all([second.done, other.done]);
  assert.equal(a.composer.draft.text, "первое второе");
  assert.equal(b.composer.draft.text, "для B");
});

test("cancelling one chat's transcription leaves the other chat's running", async (t) => {
  const { session, recorders, advance } = browser(t);
  onRoute(t, "/threads/thr_b");
  const a = threadComposer("thr_a");
  const b = threadComposer("thr_b");
  manualImprovement.register(b.composer);
  const pending = heldTranscriptions(session);
  const jobA = await record(session, recorders, advance, "thr_a", a.composer);
  const jobB = await record(session, recorders, advance, "thr_b", b.composer);

  session.cancelTranscriptions({ composerKey: "composer-thr_a", scopeKey: "thread:thr_a" });
  assert.deepEqual(session.getSnapshot().jobs.map((job) => job.scopeKey), ["thread:thr_b"]);
  pending[0]!.result.resolve({ ok: true, text: "отменённое", error: null });
  pending[1]!.result.resolve({ ok: true, text: "живое", error: null });
  await Promise.all([jobA.done, jobB.done]);
  assert.equal(a.composer.draft.text, "");
  assert.equal(b.composer.draft.text, "живое");
});

test("cancelling a chat's transcription frees that chat for a new recording", async (t) => {
  const { session, recorders, advance } = browser(t);
  onRoute(t, "/threads/thr_a");
  const a = threadComposer("thr_a");
  manualImprovement.register(a.composer);
  const pending = heldTranscriptions(session);
  await record(session, recorders, advance, "thr_a", a.composer);
  session.cancelTranscriptions({ composerKey: "composer-thr_a", scopeKey: "thread:thr_a" });
  const next = await record(session, recorders, advance, "thr_a", a.composer);
  pending[0]!.result.resolve({ ok: true, text: "отменённое", error: null });
  pending[1]!.result.resolve({ ok: true, text: "следующее", error: null });
  await next.done;
  assert.equal(a.composer.draft.text, "следующее");
});

test("Enter in chat A, then a move to chat B: A's draft is sent through the thread API", async (t) => {
  const { session, recorders, advance } = browser(t);
  const location = onRoute(t, "/threads/thr_a");
  const a = threadComposer("thr_a", "Префикс.");
  manualImprovement.register(a.composer);
  const sentThroughApi: ThreadSendRequest[] = [];
  session.setThreadSender({ send: async (request) => { sentThroughApi.push(request); }, spawn: async () => { throw new Error("no spawn"); } });
  const pending = heldTranscriptions(session);

  const job = await record(session, recorders, advance, "thr_a", a.composer);
  assert.equal(session.requestSendAfterTranscription({ composerKey: "composer-thr_a", scopeKey: "thread:thr_a" }), true);
  // The user leaves for B: A's composer is no longer on screen.
  location.pathname = "/threads/thr_b";
  manualImprovement.dispose();
  pending[0]!.result.resolve({ ok: true, text: "готово", error: null });
  await job.done;

  assert.deepEqual(sentThroughApi, [{
    threadId: "thr_a",
    mode: "queue-if-active",
    input: [{ type: "text", text: "Префикс. готово", mentions: [] }],
  }]);
  assert.equal(a.composer.draft.text, "");
  assert.deepEqual(a.sent, []);
  assert.equal(location.pathname, "/threads/thr_b");
});

test("without Enter, a text for a chat that is off screen only waits in its draft", async (t) => {
  const { session, recorders, advance } = browser(t);
  onRoute(t, "/threads/thr_b");
  const a = threadComposer("thr_a");
  const sentThroughApi: unknown[] = [];
  session.setThreadSender({ send: async (request) => { sentThroughApi.push(request); }, spawn: async () => { throw new Error("no spawn"); } });
  const pending = heldTranscriptions(session);
  const job = await record(session, recorders, advance, "thr_a", a.composer);
  pending[0]!.result.resolve({ ok: true, text: "черновик", error: null });
  await job.done;
  assert.equal(a.composer.draft.text, "черновик");
  assert.deepEqual(sentThroughApi, []);
});

test("a background send carries the whole draft and the pickers, like Enter in that chat", async (t) => {
  const { session, recorders, advance } = browser(t);
  onRoute(t, "/threads/thr_b");
  const file = { type: "localFile", path: "/uploads/x.txt", name: "x.txt", sizeBytes: 12, sourceProjectId: "proj" };
  const a = threadComposer("thr_a", "", [file], { model: "opus", reasoningLevel: "high", permissionMode: "auto" });
  const sentThroughApi: ThreadSendRequest[] = [];
  session.setThreadSender({ send: async (request) => { sentThroughApi.push(request); }, spawn: async () => { throw new Error("no spawn"); } });
  const pending = heldTranscriptions(session);
  const job = await record(session, recorders, advance, "thr_a", a.composer, { forceSend: true });
  pending[0]!.result.resolve({ ok: true, text: "с вложением", error: null });
  await job.done;
  assert.deepEqual(sentThroughApi, [{
    threadId: "thr_a",
    mode: "queue-if-active",
    input: [
      { type: "text", text: "с вложением", mentions: [] },
      { type: "localFile", path: "/uploads/x.txt", sourceProjectId: "proj", name: "x.txt", sizeBytes: 12 },
    ],
    model: "opus",
    reasoningLevel: "high",
    permissionMode: "auto",
    executionInputSources: { model: "client-preference", reasoningLevel: "client-preference", permissionMode: "client-preference" },
  }]);
  assert.equal(a.composer.draft.text, "");
  assert.equal(a.composer.draft.attachments.length, 0);
});

test("the parallel transcription limit comes from the settings", async (t) => {
  const { session, recorders, advance } = browser(t);
  onRoute(t, "/threads/thr_a");
  assert.equal(DEFAULT_DICTATION_BEHAVIOR.maxParallelTranscriptions, 4);
  heldTranscriptions(session);
  const twoAtOnce = { ...DEFAULT_DICTATION_BEHAVIOR, maxParallelTranscriptions: 2 };
  const win = window;
  win.localStorage = { getItem: () => JSON.stringify(twoAtOnce), setItem() {} } as unknown as Storage;
  t.after(() => { Reflect.deleteProperty(win, "localStorage"); });
  for (let i = 0; i < 2; i += 1) {
    await record(session, recorders, advance, `thr_${i}`, threadComposer(`thr_${i}`).composer);
  }
  assert.equal(await session.startRecording({ kind: "thread", threadId: "thr_x" }), false);
  session.cancelTranscriptions();
  assert.equal(await session.startRecording({ kind: "thread", threadId: "thr_x" }), true);
});


test("Enter sends the draft even if it was edited during the transcription, as BB's own voice input does", async (t) => {
  const { session, recorders, advance } = browser(t);
  onRoute(t, "/threads/thr_b");
  const a = threadComposer("thr_a", "Начало.");
  const sentThroughApi: ThreadSendRequest[] = [];
  session.setThreadSender({ send: async (request) => { sentThroughApi.push(request); }, spawn: async () => { throw new Error("no spawn"); } });
  const pending = heldTranscriptions(session);
  const job = await record(session, recorders, advance, "thr_a", a.composer, { forceSend: true });
  a.composer.replace({ text: "Начало. Допечатал.", mentions: [] });
  pending[0]!.result.resolve({ ok: true, text: "готово", error: null });
  await job.done;
  assert.deepEqual(sentThroughApi.map((request) => request.input[0]), [{ type: "text", text: "Начало. Допечатал. готово", mentions: [] }]);
  assert.equal(a.composer.draft.text, "");
});

test("Enter on screen submits an edited draft too", async (t) => {
  const { session, recorders, advance } = browser(t);
  onRoute(t, "/threads/thr_a");
  const a = threadComposer("thr_a", "Начало.");
  manualImprovement.register(a.composer);
  const pending = heldTranscriptions(session);
  const job = await record(session, recorders, advance, "thr_a", a.composer, { forceSend: true });
  a.composer.replace({ text: "Начало. Допечатал.", mentions: [] });
  pending[0]!.result.resolve({ ok: true, text: "готово", error: null });
  await job.done;
  assert.deepEqual(a.sent, ["Начало. Допечатал. готово"]);
});

test("Enter in a new chat, then leaving it: the chat is created with its picked project, environment and pickers", async (t) => {
  const { session, recorders, advance } = browser(t);
  onRoute(t, "/threads/thr_other");
  let draft = { text: "", mentions: [] as any[], attachments: [] as any[] };
  const composer = {
    key: "composer-new",
    scope: { kind: "new-thread", projectId: "proj_a" },
    selection: { projectId: "proj_a", environment: { type: "personal" }, providerId: "claude-code", model: "opus" },
    get draft() { return draft; },
    isSubmitting: false,
    isSubmittingBlocked: false,
    replace(next: any) { draft = { attachments: draft.attachments, ...(typeof next === "function" ? next(draft) : next) }; },
  } as unknown as PluginComposerApi;
  const spawned: unknown[] = [];
  session.setThreadSender({ send: async () => { throw new Error("no send"); }, spawn: async (request) => { spawned.push(request); } });
  const pending = heldTranscriptions(session);
  assert.equal(await session.startRecording({ kind: "new-thread", projectId: "proj_a" }, composer), true);
  recorders.at(-1)!.emit("WEBM-new");
  advance();
  const done = session.stopAndTranscribe({ forceSend: true });
  await tick();
  pending[0]!.result.resolve({ ok: true, text: "новая задача", error: null });
  await done;
  assert.deepEqual(spawned, [{
    origin: "app",
    projectId: "proj_a",
    environment: { type: "personal" },
    input: [{ type: "text", text: "новая задача", mentions: [] }],
    providerId: "claude-code",
    model: "opus",
    executionInputSources: { providerId: "client-preference", model: "client-preference" },
  }]);
  assert.equal(draft.text, "");
});

