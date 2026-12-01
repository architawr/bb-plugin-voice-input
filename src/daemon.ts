import { dictionary } from "./i18n/index.ts";
// Запуск и вызов демона распознавания. Демон живёт дольше воркера плагина:
// модель загружается десятки секунд, и платить это на каждую фразу нельзя.
import { spawn } from "node:child_process";
import { createConnection } from "node:net";
import { mkdir, open, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import type { EngineId } from "./contract.js";
import type { HostPaths } from "./paths.js";
import { EMBEDDED_ASSETS } from "./embedded-assets.generated.js";

const DAEMON_START_TIMEOUT_MS = 20_000;
const PING_TIMEOUT_MS = 2_000;
/** Верхняя граница слотов: столько демонов на движок может быть запущено. */
const MAX_DAEMON_SLOTS = 8;

export type DaemonRequest =
  | { op: "ping" }
  | { op: "warmup"; engine: EngineId; model: string }
  | {
      op: "transcribe";
      engine: EngineId;
      model: string;
      language: string;
      audioPath: string;
      prompt: string | null;
    }
  | { op: "shutdown" };

export type DaemonResponse =
  | { ok: true; text?: string; engine?: string; durationMs?: number; loaded?: string[] }
  | { ok: false; code: string; message: string };

/** Разложить питоновские исходники рядом с окружением: хост едет одним бандлом. */
export async function materializePython(paths: HostPaths): Promise<void> {
  await mkdir(paths.pythonDir, { recursive: true });
  for (const [name, source] of Object.entries(EMBEDDED_ASSETS)) {
    if (name.endsWith(".py")) {
      await writeFile(`${paths.pythonDir}/${name}`, source, "utf8");
    }
  }
}

export async function callDaemon(
  paths: HostPaths,
  engine: EngineId,
  request: DaemonRequest,
  timeoutMs: number,
  slot = 0,
): Promise<DaemonResponse> {
  return await new Promise<DaemonResponse>((resolve, reject) => {
    const connection = createConnection(paths.socketPath(engine, slot));
    let buffer = "";
    const timer = setTimeout(() => {
      connection.destroy();
      reject(new Error("timeout"));
    }, timeoutMs);

    const finish = (result: DaemonResponse) => {
      clearTimeout(timer);
      connection.end();
      resolve(result);
    };

    connection.on("connect", () => {
      connection.write(`${JSON.stringify(request)}\n`);
    });
    connection.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline >= 0) {
        try {
          finish(JSON.parse(buffer.slice(0, newline)) as DaemonResponse);
        } catch (error) {
          clearTimeout(timer);
          connection.destroy();
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      }
    });
    connection.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

/**
 * Жив ли демон. Мёртвым считаем только сокет, к которому нельзя подключиться:
 * старый однопоточный демон, занятый распознаванием, принимает соединение,
 * но отвечает на ping лишь после прогона. Такой демон занят, а не мёртв —
 * удалить его сокет значило бы поднять вторую копию модели.
 */
async function isAlive(paths: HostPaths, engine: EngineId, slot = 0): Promise<boolean> {
  if (!existsSync(paths.socketPath(engine, slot))) {
    return false;
  }
  return await new Promise<boolean>((resolve) => {
    const connection = createConnection(paths.socketPath(engine, slot));
    let connected = false;
    let buffer = "";
    const done = (alive: boolean) => {
      clearTimeout(timer);
      connection.destroy();
      resolve(alive);
    };
    const timer = setTimeout(() => done(connected), PING_TIMEOUT_MS);
    connection.on("connect", () => {
      connected = true;
      connection.write(`${JSON.stringify({ op: "ping" })}\n`);
    });
    connection.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      if (buffer.includes("\n")) done(true);
    });
    connection.on("error", () => done(false));
    connection.on("close", () => done(connected && buffer.includes("\n")));
  });
}

/**
 * Поднять демон, если он не отвечает. Процесс отвязывается от воркера плагина:
 * BB усыпляет воркер через пять минут простоя, а модель должна оставаться тёплой.
 */
export async function ensureDaemon(
  paths: HostPaths,
  engine: EngineId,
  idleTimeoutSeconds: number,
  language = "en",
  slot = 0,
): Promise<void> {
  if (await isAlive(paths, engine, slot)) {
    return;
  }
  await rm(paths.socketPath(engine, slot), { force: true });
  await materializePython(paths);

  const python = paths.venvPython(engine);
  if (!existsSync(python)) {
    throw new Error(
      dictionary(language).system.engineMissing(engine),
    );
  }

  const logFile = await open(paths.daemonLog(engine), "a");
  const child = spawn(python, [`${paths.pythonDir}/voiced.py`, paths.socketPath(engine, slot)], {
    detached: true,
    stdio: ["ignore", logFile.fd, logFile.fd],
    env: {
      ...process.env,
      VOICE_INPUT_IDLE_TIMEOUT: String(idleTimeoutSeconds),
      // Без этого каждая загрузка модели ходит в сеть за ревизией.
      HF_HUB_DISABLE_TELEMETRY: "1",
    },
  });
  child.unref();
  await logFile.close();

  const deadline = Date.now() + DAEMON_START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await isAlive(paths, engine, slot)) {
      return;
    }
    await delay(250);
  }
  throw new Error(
    dictionary(language).system.daemonFailed(DAEMON_START_TIMEOUT_MS / 1000, paths.daemonLog(engine)),
  );
}

/** Остановить все демоны движка: основной и запущенные для параллельных распознаваний. */
export async function stopDaemon(paths: HostPaths, engine: EngineId): Promise<void> {
  for (let slot = 0; slot < MAX_DAEMON_SLOTS; slot += 1) {
    if (!existsSync(paths.socketPath(engine, slot))) {
      continue;
    }
    try {
      await callDaemon(paths, engine, { op: "shutdown" }, PING_TIMEOUT_MS, slot);
    } catch {
      // Демон мог уже выйти сам по простою.
    }
  }
}

const busySlots = new Map<EngineId, Set<number>>();
const slotWaiters = new Map<EngineId, Array<() => void>>();

/**
 * Выполнить распознавание в свободном демоне. Каждый демон держит свою копию
 * модели и считает по одному прогону, поэтому одновременные распознавания идут
 * в разных демонах: занятые — свободный слот с наименьшим номером, при нехватке
 * поднимается следующий, пока их не станет `limit`. Дальше ждём освобождения.
 */
export async function withDaemonSlot<T>(engine: EngineId, limit: number, run: (slot: number) => Promise<T>): Promise<T> {
  const busy = busySlots.get(engine) ?? new Set<number>();
  busySlots.set(engine, busy);
  const max = Math.max(1, Math.min(MAX_DAEMON_SLOTS, limit));
  let slot = -1;
  for (;;) {
    for (let candidate = 0; candidate < max; candidate += 1) {
      if (!busy.has(candidate)) {
        slot = candidate;
        break;
      }
    }
    if (slot >= 0) break;
    await new Promise<void>((resolve) => {
      const waiters = slotWaiters.get(engine) ?? [];
      waiters.push(resolve);
      slotWaiters.set(engine, waiters);
    });
  }
  busy.add(slot);
  try {
    return await run(slot);
  } finally {
    busy.delete(slot);
    slotWaiters.get(engine)?.shift()?.();
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
