---
title: Architecture
type: architecture
created: 2026-10-01
updated: 2026-10-30
status: active
confidence: medium
tags: [architecture, runtime, bb-plugin]
sources:
  - server.ts
  - host.ts
  - app.tsx
  - src/contract.ts
  - src/settings-store.ts
  - src/secret-store.ts
  - src/host-contract.ts
  - src/ai-service-compat.ts
  - src/frontend/global-voice-session.ts
  - src/frontend/voice-interceptor.ts
  - src/frontend/composer-insert.ts
  - src/cloud.ts
  - python/engines.py
  - src/paths.ts
  - python/voiced.py
  - package.json
  - scripts/embed-assets.mjs
  - src/daemon.ts
  - src/embedded-assets.generated.ts
  - src/frontend/hotkey.ts
---
# Architecture

TL;DR: The plugin server registers BB-facing RPC, CLI, and AI-service interfaces; the React settings page uses plugin RPC; config is pushed to connected hosts, and BB host resolution selects the machine for a transcription request (`server.ts:353-558`, `server.ts:244-256`, `server.ts:819-855`).

## System Context

BB routes voice-service requests and plugin-page calls into the plugin. The plugin server pushes configuration to every connected host; it resolves a host for each host RPC, and that host calls cloud APIs or local Python engines for transcription (`server.ts:172-175`, `server.ts:244-256`, `server.ts:819-855`, `host.ts:278-351`).

## Containers

```mermaid
C4Container
  title BB Voice Input runtime
  Person(user, "BB user", "Records speech and configures the plugin")
  Container(bb, "BB runtime", "BB Plugin SDK", "Loads plugin server and routes RPC")
  Container(ui, "Plugin settings UI", "React", "Edits settings and starts management actions")
  Container(server, "Plugin server", "TypeScript", "Registers AI service, RPC, CLI; forwards host calls")
  Container(host, "Recognition host", "Node.js", "Stores host data and dispatches transcription")
  Container(local, "Local engine daemon", "Python", "Loads Whisper or GigaAM over a Unix socket")
  ContainerDb(files, "Host files and model caches", "JSON, JSONL, files", "Config, keys, recordings, history, models")
  System_Ext(cloud, "Cloud transcription APIs", "Groq, OpenAI, Google")
  Rel(user, ui, "Uses")
  Rel(user, bb, "Selects voice service and CLI")
  Rel(ui, server, "Plugin RPC")
  Rel(bb, server, "AI service and CLI calls")
  Rel(server, host, "Host RPC and config push")
  Rel(host, local, "JSON lines over Unix socket")
  Rel(host, files, "Reads and writes")
  Rel(host, cloud, "HTTPS with audio and key")
```

The UI is the plugin settings app registered from `package.json`; BB invokes the plugin server and host entries separately (`package.json:6-27`). The host contract combines management methods with the SDK AI-services host contract (`src/host-contract.ts:1-10`). The build script generates `EMBEDDED_ASSETS` from Python source; the host materializes its `.py` entries beside the engine environment before starting a daemon (`scripts/embed-assets.mjs:1-29`, `src/embedded-assets.generated.ts:1-7`, `src/daemon.ts:32-39`).

## Building Blocks

- **Plugin server** — `server.ts` registers the page RPC handlers, host client, AI service, and CLI commands (`server.ts:172-175`, `server.ts:353-591`).
- **Recognition host** — `host.ts` implements the management contract and `ai.voice.transcribe` path (`host.ts:432-557`).
- **Contracts and settings** — `src/contract.ts` defines engine IDs, shared configuration, and host RPC methods; `src/settings-store.ts` owns persisted settings validation and defaults. Browser hotkey conversion selects platform-specific fields, with separate Windows and non-Windows settings (`src/contract.ts:8-210`, `src/settings-store.ts:20-115`, `src/frontend/hotkey.ts:149-205`).
- **Browser dictation** — `src/frontend/` detects triggers, keeps recording state at page scope, and inserts text into BB drafts (`src/frontend/voice-interceptor.ts:23-49`, `src/frontend/global-voice-session.ts:105-164`, `src/frontend/composer-insert.ts:1-5`).
- **Local engines** — `python/voiced.py` serves JSON requests over a Unix socket; `python/engines.py` implements Whisper and GigaAM (`python/voiced.py:1-9`, `python/engines.py:22-35`, `python/engines.py:225`).
- **Daemon lifecycle** — `src/daemon.ts` pings an engine socket, removes a stale path, materializes Python assets, starts a detached worker and polls until the daemon answers. `stopDaemon` requests shutdown and removes the socket path (`src/daemon.ts:84-154`).
- **Cloud engines** — `src/cloud.ts` calls OpenAI-compatible transcription APIs and Google Gemini APIs (`src/cloud.ts:57-90`, `src/cloud.ts:99-154`).

## Key Flows

### Browser recording to BB draft

1. `src/frontend/voice-interceptor.ts` identifies a composer microphone or configured hotkey and starts a recording in the page-scoped session; several transcriptions can run at once, one per stopped recording (`src/frontend/voice-interceptor.ts:234-249`, `src/frontend/voice-interceptor.ts:304-315`).
2. `src/frontend/global-voice-session.ts` requests microphone permission, records chunks, then encodes the completed blob as base64 (`src/frontend/global-voice-session.ts:212-260`, `src/frontend/global-voice-session.ts:338-418`).
3. The session calls the configured transcribe function or the plugin RPC route; the server forwards audio to `transcribeDirect` on the selected host (`src/frontend/global-voice-session.ts:390-418`, `server.ts:514-531`).
4. The host transcribes and returns text; the browser inserts it at the live or remembered caret and updates the BB draft in localStorage (`host.ts:554-566`, `src/frontend/global-voice-session.ts:511-565`).

### Host transcription

1. The host loads its config and secret values, decodes audio, and persists a recording when configured (`host.ts:127-140`, `host.ts:387-411`).
2. `runTranscription` selects a cloud API call or starts the local daemon (`host.ts:265-351`).
3. The host repairs vocabulary terms, cleans text, optionally runs the AI pass, appends history, and prunes old recording-day directories (`host.ts:192-229`, `host.ts:353-384`).
4. The result returns through host RPC to the plugin server and browser (`host.ts:554-566`, `server.ts:514-531`).

## Invariants

- API-key values are removed from server-pushed config and resolved from the host secret file or host environment (`server.ts:194-230`, `host.ts:127-140`).
- Only the selected local engine daemon remains active after config changes; changing engine or Whisper model stops stale local daemons (`host.ts:465-481`).
- Each local Python daemon runs one inference at a time behind a lock, because the loaded models are not treated as safe for parallel runs (`python/voiced.py`). Parallel transcriptions go to separate daemons (slots) with their own model copy, up to `maxParallelTranscriptions`; slot 0 keeps the original socket path (`withDaemonSlot` in `src/daemon.ts`, `HostPaths.socketPath`).
- The voice service accepts transcription while text completion returns a request failure (`host.ts:546-557`).
- Settings patches are validated against known keys and their field schemas before storage (`src/settings-store.ts:133-143`, `server.ts:474-493`).

## Cross-cutting concerns

### Data and secrets

Server-side plugin settings live in BB key-value storage; host configuration, secrets, histories, recordings, Python environments, and sockets live under the host data directory (`server.ts:160-169`, `src/paths.ts:8-21`). Secret files are written with mode `0600` and chmod is applied even to pre-existing files (`src/secret-store.ts:36-53`). See [Data model](data-model.md).

### Errors and timeouts

The UI maps RPC failures to toasts and refreshes settings after failed saves (`app.tsx:482-501`). Server host calls set operation-specific timeouts for engine setup, model download, and transcription (`server.ts:31-37`, `server.ts:450-503`). The browser's fallback RPC call aborts after 10 minutes (`src/frontend/global-voice-session.ts:390-410`).

### Compatibility

AI-service registration tries, in order, `kinds` plus `transcribe`, `transcribe` only, then legacy `kinds` only; it stops on the first successful registration and rethrows the final error if all attempts fail (`src/ai-service-compat.ts:1-27`).

## Related pages

- [Dictation](features/dictation.md)
- [Transcription](features/transcription.md)
- [Settings and engine management](features/settings-and-engine-management.md)
- [API](api.md)
- [Data model](data-model.md)

<!-- lane-pilot:backlinks -->
## Referenced by

- [BB Voice Input — Overview](overview.md)
