// Отправка черновика чата, который уже не на экране, как это делает BB, когда
// голосовой ввод заканчивается после ухода с композера: `composer.submit()`
// работает только на экране, поэтому тот же запрос — текст, упоминания, вложения,
// значения пикеров — уходит через `bb.sdk.threads.send` (тред) или
// `bb.sdk.threads.spawn` (новый чат). Повторяет promptDraftFromComposerDraft +
// promptDraftToInput + buildAutoFollowUpRequest из BB.

import type { ComposerDraftSnapshot, ComposerMention, ComposerSelection, PluginBrowserBbSdk } from "@get-bb/plugin-sdk/app";

export type ThreadSendRequest = Parameters<PluginBrowserBbSdk["threads"]["send"]>[0];
export type ThreadSpawnRequest = Parameters<PluginBrowserBbSdk["threads"]["spawn"]>[0];
type PromptInput = ThreadSendRequest["input"][number];
type TextMention = Extract<PromptInput, { type: "text" }>["mentions"][number];

function mentionResource(mention: ComposerMention): TextMention["resource"] {
  const { from: _from, to: _to, ...target } = mention;
  if (target.kind !== "plugin") return target as TextMention["resource"];
  const { provider, id, ...plugin } = target;
  return { ...plugin, itemId: `${provider}:${id}` } as TextMention["resource"];
}

export function draftToInput(draft: ComposerDraftSnapshot): PromptInput[] {
  const input: PromptInput[] = [];
  const trimStart = draft.text.length - draft.text.trimStart().length;
  const trimEnd = draft.text.trimEnd().length;
  const text = draft.text.slice(trimStart, trimEnd);
  if (text.length > 0) {
    const attached = new Set(draft.attachments.map((attachment) => attachment.path));
    const mentions = draft.mentions
      .filter((mention) => mention.kind !== "attachment" || attached.has(mention.path))
      .flatMap((mention): TextMention[] => {
        const start = Math.max(mention.from, trimStart);
        const end = Math.min(mention.to, trimEnd);
        return start < end ? [{ start: start - trimStart, end: end - trimStart, resource: mentionResource(mention) }] : [];
      })
      .filter((mention) => mention.start >= 0 && mention.end > mention.start && mention.end <= text.length)
      .sort((left, right) => left.start - right.start || left.end - right.end);
    input.push({ type: "text", text, mentions });
  }
  for (const attachment of draft.attachments) {
    const owner = attachment.hostId !== undefined
      ? { hostId: attachment.hostId }
      : attachment.sourceProjectId === undefined ? {} : { sourceProjectId: attachment.sourceProjectId };
    if (attachment.type === "localImage") {
      input.push({ type: "localImage", path: attachment.path, ...owner });
      continue;
    }
    input.push({
      type: "localFile",
      path: attachment.path,
      ...owner,
      name: attachment.name,
      ...(attachment.sizeBytes ? { sizeBytes: attachment.sizeBytes } : {}),
      ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}),
    });
  }
  return input;
}

/**
 * The follow-up request Enter would make in that thread. The picker values go as
 * "client-preference": they run this turn without pinning a model override on the thread.
 */
export function backgroundSendRequest(threadId: string, draft: ComposerDraftSnapshot, selection: ComposerSelection | null): ThreadSendRequest | null {
  const input = draftToInput(draft);
  if (!input.length) return null;
  const picked = selection ?? {};
  const sources: NonNullable<ThreadSendRequest["executionInputSources"]> = {};
  for (const field of ["model", "reasoningLevel", "serviceTier", "permissionMode"] as const) {
    if (picked[field] !== undefined) sources[field] = "client-preference";
  }
  return {
    threadId,
    input,
    mode: "queue-if-active",
    ...(picked.model !== undefined ? { model: picked.model } : {}),
    ...(picked.reasoningLevel !== undefined ? { reasoningLevel: picked.reasoningLevel } : {}),
    ...(picked.serviceTier !== undefined ? { serviceTier: picked.serviceTier } : {}),
    ...(picked.permissionMode !== undefined ? { permissionMode: picked.permissionMode } : {}),
    ...(Object.keys(sources).length ? { executionInputSources: sources } : {}),
  } as ThreadSendRequest;
}

/**
 * What Enter in a new-chat composer creates: a thread in the picked project and
 * environment, with the picked provider and model, as the app itself creates it.
 */
export function backgroundSpawnRequest(draft: ComposerDraftSnapshot, selection: ComposerSelection | null): ThreadSpawnRequest | null {
  const input = draftToInput(draft);
  if (!input.length || !selection?.projectId) return null;
  const sources: NonNullable<ThreadSpawnRequest["executionInputSources"]> = {};
  for (const field of ["providerId", "model", "reasoningLevel", "serviceTier", "permissionMode"] as const) {
    if (selection[field] !== undefined) sources[field] = "client-preference";
  }
  return {
    origin: "app",
    projectId: selection.projectId,
    environment: selection.environment ?? { type: "project-default" },
    input,
    ...(selection.providerId !== undefined ? { providerId: selection.providerId } : {}),
    ...(selection.model !== undefined ? { model: selection.model } : {}),
    ...(selection.reasoningLevel !== undefined ? { reasoningLevel: selection.reasoningLevel } : {}),
    ...(selection.serviceTier !== undefined ? { serviceTier: selection.serviceTier } : {}),
    ...(selection.permissionMode !== undefined ? { permissionMode: selection.permissionMode } : {}),
    ...(Object.keys(sources).length ? { executionInputSources: sources } : {}),
  } as ThreadSpawnRequest;
}
