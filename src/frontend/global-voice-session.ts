// Глобальная сессия голосовой записи в браузере.
// Живёт на уровне окна приложения (App-level singleton) и не зависит
// от смены вкладок, роутинга или размонтирования компонентов PromptBox.

import { toast } from "sonner";
import type { PluginComposerApi } from "@get-bb/plugin-sdk/app";
import {
  findComposerEditor,
  getComposerPlainText,
  getRememberedComposerCaret,
  insertIntoDraftText,
  insertTranscriptAtCaret,
  resolveComposerInsertOffset,
} from "./composer-insert.ts";
import { frontendLanguage, words } from "./words.ts";
import { manualImprovement } from "./manual-improvement.ts";
import {
  captureComposerDestination,
  captureDestinationFromComposer,
  currentComposerRoute,
  deliverToComposer,
  draftSignature,
  type ComposerDestination,
} from "./composer-delivery.ts";
import { createSilenceState, readDictationBehavior, silenceStep, type DictationBehavior, type SilenceState } from "./dictation-behavior.ts";
import {
  getDictationSettings,
  isAiPassContextDraftEnabled,
  isAiPassThreadContextEnabled,
  manualEditingEnabled,
} from "./dictation-settings.ts";
import { backgroundSendRequest, backgroundSpawnRequest, type ThreadSendRequest, type ThreadSpawnRequest } from "./background-send.ts";

export type VoiceRecordingState = "idle" | "recording" | "transcribing" | "error";

export interface VoiceTarget {
  kind: "thread" | "new-thread";
  threadId?: string;
  projectId?: string;
  originPath?: string;
  threadTitle?: string;
  promptContext?: string;
}

/**
 * One recording being transcribed. Recording + transcription is one operation per chat:
 * a chat starts no new recording until its job ends. Different chats run in parallel.
 */
export interface TranscriptionJobView {
  readonly id: number;
  /** `thread:<id>` or `new-thread:<projectId>`, the same as improvementScope(). */
  readonly scopeKey: string;
  /** The composer handle's key, when one was captured at the start of the recording. */
  readonly composerKey: string | null;
  readonly target: VoiceTarget | null;
  /** Enter was pressed: send the draft once this text is in it. */
  readonly sendPending: boolean;
}

export interface FailedTranscriptionView {
  readonly id: number;
  readonly scopeKey: string;
  readonly composerKey: string | null;
  readonly target: VoiceTarget | null;
  readonly error: string;
  readonly durationMs: number;
  readonly sizeBytes: number;
  readonly filename: string;
  readonly mimeType: string;
  readonly createdAt: number;
  readonly sendPending: boolean;
}

export interface VoiceSessionSnapshot {
  /** The microphone only: "recording" or "idle". Transcriptions live in `jobs`. */
  state: VoiceRecordingState;
  durationMs: number;
  levels: number[];
  target: VoiceTarget | null;
  error: string | null;
  jobs: readonly TranscriptionJobView[];
  failedJobs: readonly FailedTranscriptionView[];
}

export type VoicePlace = { composerKey?: string | null; scopeKey: string };

/** `bb.sdk.threads` for a chat whose composer is not on screen. */
export interface ThreadSender {
  send(request: ThreadSendRequest): Promise<void>;
  spawn(request: ThreadSpawnRequest): Promise<void>;
}

const TRANSCRIBE_TIMEOUT_MS = 10 * 60 * 1000;

export function voiceScopeKey(target: { kind: string; threadId?: string | null; projectId?: string | null } | null | undefined): string {
  if (!target) return "";
  return target.kind === "thread" ? `thread:${target.threadId ?? ""}` : `new-thread:${target.projectId ?? ""}`;
}

export function jobMatches(job: { composerKey: string | null; scopeKey: string }, place: VoicePlace): boolean {
  if (job.composerKey && place.composerKey) return job.composerKey === place.composerKey;
  return job.scopeKey === place.scopeKey;
}

interface TranscriptionJob {
  id: number;
  target: VoiceTarget | null;
  scopeKey: string;
  composerKey: string | null;
  destination: ComposerDestination | null;
  abort: AbortController;
  sendPending: boolean;
  cancelled: boolean;
}

interface FailedTranscription {
  id: number;
  scopeKey: string;
  composerKey: string | null;
  target: VoiceTarget | null;
  destination: ComposerDestination | null;
  audioBlob: Blob;
  mimeType: string;
  filename: string;
  durationMs: number;
  error: string;
  createdAt: number;
  sendPending: boolean;
  passiveAutoSend: boolean;
  customTranscribeFn?: TranscribeFunction;
}

function buildDownloadFilename(createdAt: number, originalFilename: string): string {
  const dot = originalFilename.lastIndexOf(".");
  const ext = dot !== -1 ? originalFilename.slice(dot + 1) : "webm";
  const d = new Date(createdAt);
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
  return `voice-${stamp}.${ext}`;
}

export type TranscribeFunction = (args: {
  audioBase64: string;
  mimeType: string;
  filename: string;
  prompt?: string | null;
  threadId?: string;
  projectId?: string;
  threadTitle?: string;
  uiLanguage?: string;
}) => Promise<{ ok: boolean; text: string; rawText?: string; error: string | null }>;

export type StopAndTranscribeOptions =
  | TranscribeFunction
  | {
      transcribeFn?: TranscribeFunction;
      forceSend?: boolean;
    };

function threadContextFields(target: VoiceTarget | null) {
  return {
    ...(target?.threadId ? { threadId: target.threadId.slice(0, 200) } : {}),
    ...(target?.projectId ? { projectId: target.projectId.slice(0, 200) } : {}),
    ...(target?.threadTitle ? { threadTitle: target.threadTitle.slice(0, 400) } : {}),
  };
}

function resolveAudioMimeType(): string {
  if (typeof MediaRecorder === "undefined") {
    return "audio/webm";
  }
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/mp4",
    "audio/ogg;codecs=opus",
    "audio/wav",
  ];
  for (const candidate of candidates) {
    if (MediaRecorder.isTypeSupported(candidate)) {
      return candidate;
    }
  }
  return "audio/webm";
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const dataUrl = reader.result as string;
      const commaIndex = dataUrl.indexOf(",");
      if (commaIndex !== -1) {
        resolve(dataUrl.slice(commaIndex + 1));
      } else {
        resolve(dataUrl);
      }
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read audio blob"));
    reader.readAsDataURL(blob);
  });
}

function getDraftStorageKeys(target: VoiceTarget): string[] {
  const keys: string[] = [];
  if (target.kind === "new-thread") {
    keys.push("bb.promptbox.contents-draft-3");
  } else if (target.threadId) {
    if (target.projectId) {
      keys.push(
        `bb.promptbox.contents-${encodeURIComponent(target.projectId)}-${encodeURIComponent(target.threadId)}-3`,
      );
    }
    if (typeof window !== "undefined") {
      for (let i = 0; i < window.localStorage.length; i++) {
        const k = window.localStorage.key(i);
        if (
          k &&
          k.startsWith("bb.promptbox.contents-") &&
          k.includes(target.threadId) &&
          !keys.includes(k)
        ) {
          keys.push(k);
        }
      }
    }
    keys.push(`bb.promptbox.contents--${encodeURIComponent(target.threadId)}-3`);
  }
  return keys;
}

export class GlobalVoiceSession {
  // Кэшированный неизменяемый снапшот — критически важен для стабильности useSyncExternalStore в React!
  private snapshot: VoiceSessionSnapshot = {
    state: "idle",
    durationMs: 0,
    levels: [0, 0, 0, 0, 0],
    target: null,
    error: null,
    jobs: [],
    failedJobs: [],
  };

  private startedAtMs: number | null = null;
  private mediaStream: MediaStream | null = null;
  private mediaRecorder: MediaRecorder | null = null;
  private recordedChunks: Blob[] = [];
  private mimeType: string = "audio/webm";
  private recordingGeneration = 0;
  private behavior: DictationBehavior = readDictationBehavior();
  private silence: SilenceState | null = null;
  private autoStopSuppressed: () => boolean = () => false;
  private composerDestination: ComposerDestination | null = null;
  /** The recording generation whose recorder is being stopped right now. */
  private stoppingGeneration: number | null = null;
  private jobs: TranscriptionJob[] = [];
  private failedJobs: FailedTranscription[] = [];
  private nextJobId = 1;
  private threadSender: ThreadSender | null = null;

  private audioContext: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private timeData: Uint8Array<ArrayBuffer> | null = null;
  private frequencyData: Uint8Array<ArrayBuffer> | null = null;

  private timerInterval: number | null = null;
  private animationFrame: number | null = null;
  private wakeLockSentinel: { release: () => Promise<void> } | null = null;

  private transcribeFn: TranscribeFunction | null = null;

  private listeners = new Set<() => void>();

  public subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  public getSnapshot = (): VoiceSessionSnapshot => {
    return this.snapshot;
  };

  private updateSnapshot(patch: Partial<VoiceSessionSnapshot>) {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) {
      listener();
    }
  }

  public getMediaStream = (): MediaStream | null => {
    return this.mediaStream;
  };

  public getAnalyser = (): AnalyserNode | null => {
    return this.analyser;
  };

  private isResumingAudio = false;

  public resumeAudioContext = (): void => {
    if (this.audioContext && this.audioContext.state === "suspended" && !this.isResumingAudio) {
      this.isResumingAudio = true;
      void this.audioContext.resume().finally(() => {
        this.isResumingAudio = false;
      });
    }
  };

  public getDurationMs = (): number => {
    if (this.startedAtMs !== null) {
      return Date.now() - this.startedAtMs;
    }
    return this.snapshot.durationMs;
  };

  public getAudioAmplitude = (): number => {
    if (this.audioContext && this.audioContext.state === "suspended") {
      this.resumeAudioContext();
    }
    if (!this.analyser || !this.timeData) return 0.08;
    this.analyser.getByteTimeDomainData(this.timeData);
    let sumSquares = 0;
    const len = this.timeData.length;
    for (let i = 0; i < len; i++) {
      const centered = ((this.timeData[i] ?? 128) - 128) / 128;
      sumSquares += centered * centered;
    }
    const rms = Math.sqrt(sumSquares / len);
    const boosted = Math.max(0, rms - 0.005) * 8;
    return Math.min(1, Math.max(0.08, boosted ** 0.65));
  };

  /** Пока возвращает true (например, клавиша диктовки зажата), тишина запись не останавливает. */
  public setAutoStopSuppressor(fn: () => boolean) {
    this.autoStopSuppressed = fn;
  }

  private readRms(): number {
    if (!this.analyser || !this.timeData) return 0;
    this.analyser.getByteTimeDomainData(this.timeData);
    let sumSquares = 0;
    for (let i = 0; i < this.timeData.length; i++) {
      const centered = ((this.timeData[i] ?? 128) - 128) / 128;
      sumSquares += centered * centered;
    }
    return Math.sqrt(sumSquares / this.timeData.length);
  }

  private checkSilence(now: number) {
    if (!this.silence) return;
    const step = silenceStep(this.silence, this.readRms(), now, this.behavior.silenceStopSeconds);
    this.silence = step.state;
    if (step.stop && !this.autoStopSuppressed()) {
      this.silence = null;
      void this.stopAndTranscribe();
    }
  }

  public setTranscribeFn(fn: TranscribeFunction | null) {
    this.transcribeFn = fn;
  }

  public setThreadSender(fn: ThreadSender | null) {
    this.threadSender = fn;
  }

  public updateTargetTitle(title: string) {
    if (this.snapshot.target && !this.snapshot.target.threadTitle) {
      this.updateSnapshot({
        target: { ...this.snapshot.target, threadTitle: title },
      });
    }
  }

  public async startRecording(target: VoiceTarget, composer?: PluginComposerApi): Promise<boolean> {
    if (this.snapshot.state === "recording") {
      return false;
    }
    const destination = composer ? captureDestinationFromComposer(composer) : captureComposerDestination(target);
    // As before: a chat records again only after its previous recording is transcribed.
    if (this.jobs.some((job) => jobMatches(job, { composerKey: destination?.key ?? null, scopeKey: voiceScopeKey(target) }))) {
      return false;
    }
    this.behavior = readDictationBehavior();
    const limit = this.behavior.maxParallelTranscriptions;
    if (this.jobs.length >= limit) {
      this.notifyError(words().voice.tooManyTranscriptions(limit));
      return false;
    }

    const generation = ++this.recordingGeneration;
    this.composerDestination = destination;
    if (this.composerDestination) manualImprovement.clear(this.composerDestination.key);
    this.recordedChunks = [];
    this.updateSnapshot({
      state: "recording",
      target,
      durationMs: 0,
      levels: [0, 0, 0, 0, 0],
      error: null,
    });

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });

      if (generation !== this.recordingGeneration) {
        for (const track of stream.getTracks()) track.stop();
        return false;
      }

      this.mediaStream = stream;
      this.mimeType = resolveAudioMimeType();

      try {
        const AudioContextClass =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        if (AudioContextClass) {
          const audioCtx = new AudioContextClass();
          this.audioContext = audioCtx;
          if (audioCtx.state === "suspended") {
            void audioCtx.resume();
          }
          const source = audioCtx.createMediaStreamSource(stream);
          const analyser = audioCtx.createAnalyser();
          analyser.fftSize = 256;
          analyser.smoothingTimeConstant = 0.5;
          source.connect(analyser);
          this.analyser = analyser;
          this.timeData = new Uint8Array(new ArrayBuffer(analyser.fftSize));
          this.frequencyData = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));
        }
      } catch {}

      const recorder = new MediaRecorder(stream, { mimeType: this.mimeType });
      this.mediaRecorder = recorder;

      recorder.ondataavailable = (event: BlobEvent) => {
        if (generation !== this.recordingGeneration || this.mediaRecorder !== recorder) return;
        if (event.data && event.data.size > 0) {
          this.recordedChunks.push(event.data);
        }
      };

      recorder.onerror = () => {
        if (generation !== this.recordingGeneration || this.mediaRecorder !== recorder) return;
        const msg = words().voice.micError;
        this.notifyError(msg);
        this.cleanupAudio();
        this.updateSnapshot({ state: "idle", error: msg });
      };

      recorder.start(250);

      this.startedAtMs = Date.now();
      this.silence = createSilenceState(this.startedAtMs);

      this.timerInterval = window.setInterval(() => {
        if (this.startedAtMs !== null) {
          let nextLevels = this.snapshot.levels;
          if (this.analyser && this.frequencyData) {
            this.analyser.getByteFrequencyData(this.frequencyData);
            const binCount = this.analyser.frequencyBinCount;
            const step = Math.floor(binCount / 5);
            const levels: number[] = [];
            for (let i = 0; i < 5; i++) {
              let sum = 0;
              let count = 0;
              for (let j = i * step; j < (i + 1) * step && j < binCount; j++) {
                sum += this.frequencyData[j] ?? 0;
                count++;
              }
              const avg = count > 0 ? sum / count : 0;
              levels.push(Math.min(1, Math.max(0, avg / 220)));
            }
            nextLevels = levels;
          }
          this.updateSnapshot({
            durationMs: Date.now() - this.startedAtMs,
            levels: nextLevels,
          });
          this.checkSilence(Date.now());
        }
      }, 200);

      if ("wakeLock" in navigator && document.visibilityState === "visible") {
        try {
          (navigator as unknown as { wakeLock: { request: (type: string) => Promise<unknown> } }).wakeLock
            .request("screen")
            .then((sentinel) => {
              const lock = sentinel as { release: () => Promise<void> };
              if (generation !== this.recordingGeneration) {
                void lock.release().catch(() => {});
              } else {
                this.wakeLockSentinel = lock;
              }
            })
            .catch(() => {});
        } catch {}
      }

      return true;
    } catch (err) {
      if (generation !== this.recordingGeneration) return false;
      this.cleanupAudio();
      let errorMsg = words().voice.micFailed;
      if (err instanceof DOMException) {
        if (err.name === "NotAllowedError" || err.name === "SecurityError") {
          errorMsg = words().voice.micDenied;
        } else if (err.name === "NotFoundError") {
          errorMsg = words().voice.micNotFound;
        } else {
          errorMsg = err.message || errorMsg;
        }
      } else {
        errorMsg = err instanceof Error ? err.message : String(err);
      }
      this.updateSnapshot({ state: "idle", error: errorMsg });
      this.notifyError(errorMsg);
      return false;
    }
  }

  /** Enter during transcription: the latest job for this place sends its draft once the text is in. */
  public requestSendAfterTranscription(place?: VoicePlace): boolean {
    const job = [...this.jobs].reverse().find((item) => !place || jobMatches(item, place));
    if (!job) return false;
    job.sendPending = true;
    this.publishJobs();
    return true;
  }

  public getJobs = (): readonly TranscriptionJobView[] => this.snapshot.jobs;

  public getFailedJobs = (): readonly FailedTranscriptionView[] => this.snapshot.failedJobs;

  private publishJobs() {
    this.updateSnapshot({
      jobs: this.jobs.map(({ id, scopeKey, composerKey, target, sendPending }) => ({ id, scopeKey, composerKey, target, sendPending })),
    });
  }

  private publishFailedJobs() {
    this.updateSnapshot({
      failedJobs: this.failedJobs.map(({ id, scopeKey, composerKey, target, error, durationMs, audioBlob, filename, mimeType, createdAt, sendPending }) => ({
        id,
        scopeKey,
        composerKey,
        target,
        error,
        durationMs,
        sizeBytes: audioBlob.size,
        filename,
        mimeType,
        createdAt,
        sendPending,
      })),
    });
  }

  private finishJob(job: TranscriptionJob) {
    const before = this.jobs.length;
    this.jobs = this.jobs.filter((item) => item !== job);
    if (this.jobs.length !== before) this.publishJobs();
  }

  private recordFailedTranscription(
    job: TranscriptionJob,
    blob: Blob,
    mimeType: string,
    filename: string,
    durationMs: number,
    error: string,
    passiveAutoSend: boolean,
    customTranscribeFn?: TranscribeFunction,
  ) {
    const item: FailedTranscription = {
      id: job.id,
      scopeKey: job.scopeKey,
      composerKey: job.composerKey,
      target: job.target,
      destination: job.destination,
      audioBlob: blob,
      mimeType,
      filename,
      durationMs,
      error,
      createdAt: Date.now(),
      sendPending: job.sendPending,
      passiveAutoSend,
      customTranscribeFn,
    };
    this.failedJobs.push(item);
    this.publishFailedJobs();

    // If the composer banner is currently visible on screen, it renders the recovery UI directly;
    // otherwise show a toast so the user knows a background chat transcription failed and awaits retry/download.
    const composers = manualImprovement.getComposers();
    const bannerVisible = Boolean(
      job.destination &&
      composers.includes(job.destination.composer) &&
      currentComposerRoute() === job.destination.route,
    );
    if (!bannerVisible) {
      const chatName = job.target?.threadTitle || (job.target?.kind === "new-thread" ? words().voice.newChat : words().voice.chat);
      this.notifyError(job.target ? words().voice.failedInChat(chatName, error) : error);
    }
  }

  private notifyConfirmation(message: string) {
    if (getDictationSettings().showDictationConfirmation) toast.success(message);
  }

  private notifyError(message: string) {
    if (getDictationSettings().showDictationErrors) toast.error(message);
  }

  public async retryFailedTranscription(id: number, composer?: PluginComposerApi): Promise<boolean> {
    const item = this.failedJobs.find((entry) => entry.id === id);
    if (!item) return false;

    const destination = composer
      ? captureDestinationFromComposer(composer)
      : (item.destination && manualImprovement.getComposers().includes(item.destination.composer)
          ? item.destination
          : (item.target ? captureComposerDestination(item.target) : null) ?? item.destination);
    const scopeKey = destination ? voiceScopeKey(destination.composer.scope) : item.scopeKey;
    const composerKey = destination?.key ?? item.composerKey;

    if (this.jobs.some((job) => jobMatches(job, { composerKey, scopeKey }))) {
      return false;
    }
    this.behavior = readDictationBehavior();
    const limit = this.behavior.maxParallelTranscriptions;
    if (this.jobs.length >= limit) {
      this.notifyError(words().voice.tooManyTranscriptions(limit));
      return false;
    }

    this.failedJobs = this.failedJobs.filter((entry) => entry.id !== id);
    this.publishFailedJobs();

    const job: TranscriptionJob = {
      id: this.nextJobId++,
      target: item.target,
      scopeKey,
      composerKey,
      destination,
      abort: new AbortController(),
      sendPending: item.sendPending,
      cancelled: false,
    };
    this.jobs.push(job);
    this.publishJobs();

    await this.runTranscription(
      job,
      item.audioBlob,
      item.mimeType,
      item.filename,
      item.durationMs,
      item.passiveAutoSend,
      item.customTranscribeFn,
    );
    return true;
  }

  public downloadFailedTranscription(id: number): boolean {
    const item = this.failedJobs.find((entry) => entry.id === id);
    if (!item || typeof document === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
      return false;
    }
    const url = URL.createObjectURL(item.audioBlob);
    const link = document.createElement("a");
    link.href = url;
    link.download = buildDownloadFilename(item.createdAt, item.filename);
    link.rel = "noopener";
    link.style.display = "none";
    document.body.appendChild(link);
    try {
      link.click();
    } finally {
      link.remove();
      setTimeout(() => {
        try {
          URL.revokeObjectURL(url);
        } catch {}
      }, 1000);
    }
    return true;
  }

  public dismissFailedTranscription(id: number): void {
    const before = this.failedJobs.length;
    this.failedJobs = this.failedJobs.filter((entry) => entry.id !== id);
    if (this.failedJobs.length !== before) this.publishFailedJobs();
  }

  private async runTranscription(
    job: TranscriptionJob,
    blob: Blob,
    mimeType: string,
    filename: string,
    durationMs: number,
    passiveAutoSend: boolean,
    customTranscribeFn?: TranscribeFunction,
  ): Promise<void> {
    const currentTarget = job.target;
    const destination = job.destination;
    try {
      const audioBase64 = await blobToBase64(blob);
      if (job.cancelled) return;

      const controller = job.abort;
      const fn =
        customTranscribeFn ||
        this.transcribeFn ||
        (async (data) => {
          const timer = setTimeout(() => controller.abort(), TRANSCRIBE_TIMEOUT_MS);
          try {
            const res = await fetch("/api/v1/plugins/voice-input/rpc/transcribeAudio", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(data),
              signal: controller.signal,
            });
            const rawJson: unknown = await res.json();
            if (rawJson && typeof rawJson === "object" && "result" in rawJson) {
              return (rawJson as { result: { ok: boolean; text: string; error: string | null } }).result;
            }
            return rawJson as { ok: boolean; text: string; error: string | null };
          } finally {
            clearTimeout(timer);
          }
        });

      const rawResult: unknown = await fn({
        audioBase64,
        mimeType,
        filename,
        prompt: isAiPassContextDraftEnabled() ? currentTarget?.promptContext ?? null : null,
        ...(isAiPassThreadContextEnabled() ? threadContextFields(currentTarget) : {}),
        uiLanguage: frontendLanguage(),
      });

      if (job.cancelled) return;

      const payload: Record<string, unknown> =
        rawResult && typeof rawResult === "object" && "result" in rawResult && (rawResult as any).result && typeof (rawResult as any).result === "object"
          ? ((rawResult as any).result as Record<string, unknown>)
          : rawResult && typeof rawResult === "object"
            ? (rawResult as Record<string, unknown>)
            : {};

      const isOk = payload.ok === true;
      const text = String(payload.text ?? "").trim();
      const errorMessage =
        typeof payload.error === "string"
          ? payload.error
          : payload.error && typeof payload.error === "object" && "message" in payload.error
            ? String((payload.error as { message: unknown }).message)
            : null;

      if (!isOk || !text) {
        this.recordFailedTranscription(
          job,
          blob,
          mimeType,
          filename,
          durationMs,
          errorMessage || words().voice.notRecognized,
          passiveAutoSend,
          customTranscribeFn,
        );
        return;
      }

      const forceSend = job.sendPending;
      await this.deliverTranscript(
        text,
        currentTarget,
        typeof payload.rawText === "string" ? payload.rawText : text,
        destination,
        forceSend || passiveAutoSend,
        () => !job.cancelled,
        forceSend,
      );
    } catch (err) {
      if (job.cancelled) return;
      const msg =
        err instanceof DOMException && err.name === "AbortError"
          ? words().voice.timeout
          : err instanceof Error
            ? err.message
            : String(err);
      this.recordFailedTranscription(
        job,
        blob,
        mimeType,
        filename,
        durationMs,
        msg,
        passiveAutoSend,
        customTranscribeFn,
      );
    } finally {
      this.finishJob(job);
    }
  }

  public async stopAndTranscribe(options?: StopAndTranscribeOptions): Promise<void> {
    if (this.snapshot.state !== "recording" || this.stoppingGeneration === this.recordingGeneration) {
      return;
    }

    const customTranscribeFn = typeof options === "function" ? options : options?.transcribeFn;
    const explicitForceSend = typeof options === "object" && options !== null && options.forceSend === true;

    const currentTarget = this.snapshot.target;
    const recorder = this.mediaRecorder;
    const duration = this.getDurationMs();
    const generation = this.recordingGeneration;
    const destination = this.composerDestination;
    const settings = getDictationSettings();
    const passiveAutoSend =
      settings.ready &&
      this.behavior.autoSend &&
      !(settings.aiPassEnabled && (settings.aiPassTrigger === "manual" || settings.aiPassMode === "intent"));

    const scopeKey = voiceScopeKey(currentTarget);
    const composerKey = destination?.key ?? null;
    const job: TranscriptionJob = {
      id: this.nextJobId++,
      target: currentTarget,
      scopeKey,
      composerKey,
      destination,
      abort: new AbortController(),
      sendPending: explicitForceSend,
      cancelled: false,
    };
    this.jobs.push(job);
    this.stoppingGeneration = generation;
    this.publishJobs();

    await new Promise<void>((resolve) => {
      if (!recorder || recorder.state === "inactive") {
        resolve();
        return;
      }
      let finished = false;
      const finish = () => {
        if (!finished) {
          finished = true;
          clearTimeout(safetyTimer);
          resolve();
        }
      };
      const safetyTimer = setTimeout(finish, 1500);
      recorder.onstop = finish;
      try {
        recorder.stop();
      } catch {
        finish();
      }
    });

    if (this.stoppingGeneration === generation) this.stoppingGeneration = null;
    if (generation !== this.recordingGeneration) {
      // The recording was cancelled while the recorder was stopping.
      this.finishJob(job);
      return;
    }
    this.cleanupAudio();
    const mimeType = this.mimeType;
    const chunks = this.recordedChunks;
    this.recordedChunks = [];
    // The microphone is free now: a new recording can start while this one is transcribed.
    this.updateSnapshot({ state: "idle", target: null });

    if (duration < 500 || chunks.length === 0) {
      this.finishJob(job);
      this.notifyError(words().voice.tooShort);
      return;
    }

    const blob = new Blob(chunks, { type: mimeType });
    const ext = mimeType.includes("mp4")
      ? "m4a"
      : mimeType.includes("ogg")
        ? "ogg"
        : "webm";

    await this.runTranscription(job, blob, mimeType, `recording.${ext}`, duration, passiveAutoSend, customTranscribeFn);
  }

  private persistDraftText(target: VoiceTarget, nextText: string) {
    const storageKeys = getDraftStorageKeys(target);
    for (const storageKey of storageKeys) {
      let draft: { text: string; attachments: unknown[]; mentions?: unknown[] } = {
        text: "",
        attachments: [],
      };
      try {
        const raw = window.localStorage.getItem(storageKey);
        if (raw) draft = JSON.parse(raw);
      } catch {}

      draft.text = nextText;

      try {
        window.localStorage.setItem(storageKey, JSON.stringify(draft));
        window.dispatchEvent(
          new StorageEvent("storage", {
            key: storageKey,
            newValue: JSON.stringify(draft),
          }),
        );
      } catch {}
    }
  }

  private persistDraftInsert(target: VoiceTarget, transcript: string, offsetHint: number | null) {
    const storageKeys = getDraftStorageKeys(target);
    for (const storageKey of storageKeys) {
      let draft: { text: string; attachments: unknown[]; mentions?: unknown[] } = {
        text: "",
        attachments: [],
      };
      try {
        const raw = window.localStorage.getItem(storageKey);
        if (raw) draft = JSON.parse(raw);
      } catch {}

      const existing = typeof draft.text === "string" ? draft.text : "";
      const offset =
        offsetHint === null ? existing.length : Math.max(0, Math.min(offsetHint, existing.length));
      draft.text = insertIntoDraftText(existing, transcript, offset).text;

      try {
        window.localStorage.setItem(storageKey, JSON.stringify(draft));
        window.dispatchEvent(
          new StorageEvent("storage", {
            key: storageKey,
            newValue: JSON.stringify(draft),
          }),
        );
      } catch {}
    }
  }

  private async deliverTranscript(text: string, target: VoiceTarget | null, rawText: string = text,
    destination: ComposerDestination | null = null, autoSend = false, isCurrent: () => boolean = () => true,
    forceSend = false) {
    if (!target || !isCurrent()) return;

    if (destination) {
      const offset = currentComposerRoute() === destination.route
        ? resolveComposerInsertOffset(destination.composer.draft.text.length) : null;
      const delivered = await deliverToComposer(destination, text, rawText,
        { offset, autoSend, force: forceSend, track: !forceSend && manualEditingEnabled(), isCurrent, canAutoSend: () => {
          if (forceSend) return true;
          const settings = getDictationSettings();
          return settings.ready && this.behavior.autoSend && !(settings.aiPassEnabled &&
            (settings.aiPassTrigger === "manual" || settings.aiPassMode === "intent"));
        } });
      if (!isCurrent()) return;
      if (!delivered) {
        this.notifyError(words().voice.destinationChanged);
        return;
      }
      const onScreen = manualImprovement.getComposers().includes(destination.composer)
        && currentComposerRoute() === destination.route;
      if (onScreen) {
        this.notifyConfirmation(words().voice.pasted);
        return;
      }
      const name = target.threadTitle || (target.kind === "new-thread" ? words().voice.newChat : words().voice.chat);
      if (forceSend && destination.composer.draft.text.includes(text)) {
        await this.sendInBackground(destination, name);
        return;
      }
      this.notifyConfirmation(words().voice.movedToChat(name));
      return;
    }
    if (target.kind === "new-thread" && target.originPath && currentComposerRoute() !== target.originPath) {
      this.notifyError(words().voice.destinationChanged);
      return;
    }

    if (manualEditingEnabled()) {
      const scope = target.kind === "thread" ? `thread:${target.threadId}` : `new-thread:${target.projectId ?? ""}`;
      const onTarget = target.kind === "thread" && target.threadId
        ? window.location.pathname.includes(target.threadId) : !window.location.pathname.includes("/threads/");
      const targetEditor = onTarget ? findComposerEditor() : null;
      const offset = targetEditor ? resolveComposerInsertOffset(getComposerPlainText(targetEditor).length) : null;
      const insertion = manualImprovement.insertDictation(scope, text, rawText, offset);
      if (insertion === "blocked") {
        this.notifyError(words().improvement.mentions);
        return;
      }
      if (insertion) {
        this.notifyConfirmation(words().voice.pasted);
        return;
      }
      this.deliverManualTranscript(text, rawText, target);
      return;
    }

    const isInTarget = () => target.originPath ? currentComposerRoute() === target.originPath
      : target.kind === "thread" && target.threadId
        ? window.location.pathname.split("/").includes(target.threadId)
        : !window.location.pathname.includes("/threads/");
    const isCurrentlyInTarget = isInTarget();

    const editor = isCurrentlyInTarget ? findComposerEditor() : null;
    const liveText = editor ? getComposerPlainText(editor) : "";
    const offset = isCurrentlyInTarget
      ? resolveComposerInsertOffset(liveText.length)
      : getRememberedComposerCaret();

    if (!isCurrentlyInTarget) {
      this.persistDraftInsert(target, text, offset);

      // The text waits in that chat's draft; the user stays where they are.
      const targetName = target.threadTitle || words().voice.originChat;
      this.notifyConfirmation(words().voice.movedToChat(targetName));
    } else {
      if (editor) {
        const inserted = insertTranscriptAtCaret(editor, text, offset ?? liveText.length);
        this.persistDraftText(target, inserted.text);
      } else {
        this.persistDraftInsert(target, text, offset);
      }
      this.notifyConfirmation(words().voice.pasted);
    }
  }

  /** Safe legacy-DOM fallback when the destination composer is not mounted yet. */
  private deliverManualTranscript(text: string, rawText: string, target: VoiceTarget) {
    const onTarget = () => target.kind === "thread" && target.threadId
      ? window.location.pathname.includes(target.threadId) : !window.location.pathname.includes("/threads/");
    const editor = onTarget() ? findComposerEditor() : null;
    const offset = editor ? resolveComposerInsertOffset(getComposerPlainText(editor).length) : getRememberedComposerCaret();
    if (editor) {
      const before = getComposerPlainText(editor);
      const planned = insertIntoDraftText(before, text, offset ?? before.length);
      insertTranscriptAtCaret(editor, text, planned.offset);
      this.persistDraftText(target, planned.text);
      this.rememberManualTranscript(target, text, rawText, planned.text, planned.offset, planned.piece);
      this.notifyConfirmation(words().voice.pasted);
      return;
    }
    const key = getDraftStorageKeys(target)[0];
    let before = "";
    try {
      const saved = key ? JSON.parse(window.localStorage.getItem(key) ?? "null") : null;
      if (typeof saved?.text === "string") before = saved.text;
    } catch {}
    const planned = insertIntoDraftText(before, text, offset ?? before.length);
    this.persistDraftInsert(target, text, offset);
    this.rememberManualTranscript(target, text, rawText, planned.text, planned.offset, planned.piece);
    // No navigation: the text waits in that chat's draft. The composer observer adopts only this exact persisted draft on mount;
    // no delayed insertion into whichever editor happens to be visible.
    this.notifyConfirmation(words().voice.pasted);
  }

  private rememberManualTranscript(target: VoiceTarget, text: string, rawText: string, draft: string, offset: number, piece: string) {
    const scope = target.kind === "thread" ? `thread:${target.threadId}` : `new-thread:${target.projectId ?? ""}`;
    const from = offset + (piece.startsWith(" ") ? 1 : 0);
    manualImprovement.remember(scope, draft, from, from + text.trim().length, rawText);
  }

  /**
   * Enter was pressed for a chat that is no longer on screen. `submit()` needs the
   * composer on screen, so the same request Enter makes there goes through the thread
   * API: the whole draft with mentions and attachments, and the pickers' values.
   */
  private async sendInBackground(destination: ComposerDestination, name: string) {
    const { composer } = destination;
    const draft = composer.draft;
    let selection = composer.selection;
    if (!selection) {
      try {
        selection = JSON.parse(destination.selection);
      } catch {}
    }
    const api = this.threadSender;
    const send = composer.scope.kind === "thread"
      ? backgroundSendRequest(composer.scope.threadId, draft, selection)
      : null;
    const spawn = composer.scope.kind === "new-thread" ? backgroundSpawnRequest(draft, selection) : null;
    if (!api || (!send && !spawn)) {
      this.notifyError(words().voice.backgroundSendSkipped(name));
      return;
    }
    try {
      if (send) await api.send(send);
      else await api.spawn(spawn!);
    } catch (err) {
      this.notifyError(words().voice.backgroundSendFailed(name, err instanceof Error ? err.message : String(err)));
      return;
    }
    // Clear the draft as a sent one is cleared, unless it changed while the request ran.
    composer.replace((current) => current === draft || draftSignature(current) === draftSignature(draft)
      ? { text: "", mentions: [], attachments: [] } : current);
    manualImprovement.clear(composer.key);
    this.notifyConfirmation(words().voice.sentTo(name));
  }

  /** Stop the microphone and drop this recording; transcriptions already running continue. */
  public cancelActiveRecording() {
    this.cleanupAudio();
    this.recordedChunks = [];
    this.updateSnapshot({ state: "idle", target: null, error: null });
  }

  /** Drop the transcriptions for one place, or all of them. */
  public cancelTranscriptions(place?: VoicePlace) {
    const cancelled = this.jobs.filter((job) => !place || jobMatches(job, place));
    if (!cancelled.length) return;
    for (const job of cancelled) {
      job.cancelled = true;
      job.abort.abort();
    }
    this.jobs = this.jobs.filter((job) => !job.cancelled);
    this.publishJobs();
  }

  /** Full reset: the recording, every active transcription, and failed recovery items. */
  public cancelRecording() {
    this.cancelActiveRecording();
    this.cancelTranscriptions();
    if (this.failedJobs.length) {
      this.failedJobs = [];
      this.publishFailedJobs();
    }
  }

  public setBehavior(behavior: DictationBehavior) {
    this.behavior = behavior;
  }

  private cleanupAudio() {
    this.silence = null;
    this.recordingGeneration += 1;
    const recorder = this.mediaRecorder;
    this.mediaRecorder = null;
    if (recorder) {
      // Cancelled recorders must not append their final chunks to another session.
      recorder.ondataavailable = null;
      recorder.onerror = null;
      recorder.onstop = null;
      if (recorder.state !== "inactive") {
        try {
          recorder.stop();
        } catch {}
      }
    }
    if (this.timerInterval !== null) {
      window.clearInterval(this.timerInterval);
      this.timerInterval = null;
    }
    if (this.animationFrame !== null) {
      window.cancelAnimationFrame(this.animationFrame);
      this.animationFrame = null;
    }
    if (this.wakeLockSentinel) {
      void this.wakeLockSentinel.release().catch(() => {});
      this.wakeLockSentinel = null;
    }
    if (this.audioContext) {
      try {
        void this.audioContext.close();
      } catch {}
      this.audioContext = null;
    }
    this.analyser = null;
    this.timeData = null;
    this.frequencyData = null;

    if (this.mediaStream) {
      for (const track of this.mediaStream.getTracks()) {
        try {
          track.stop();
        } catch {}
      }
      this.mediaStream = null;
    }
    this.startedAtMs = null;
  }
}

// Единый глобальный инстанс на страницу
export const globalVoiceSession = new GlobalVoiceSession();
