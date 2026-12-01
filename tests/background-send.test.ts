import assert from "node:assert/strict";
import { test } from "node:test";
import { backgroundSendRequest, draftToInput } from "../src/frontend/background-send.ts";

test("the draft becomes the input BB's own Enter would send: trimmed text, mentions and attachments", () => {
  const draft = {
    text: "  см. @plan и @x.txt  ",
    mentions: [
      { from: 6, to: 11, label: "plan", kind: "plugin", pluginId: "tasks", provider: "task", id: "T-1", icon: null },
      { from: 14, to: 20, label: "x.txt", kind: "attachment", path: "/uploads/x.txt" },
      { from: 0, to: 1, label: "gone", kind: "attachment", path: "/uploads/removed.txt" },
    ],
    attachments: [
      { type: "localFile", path: "/uploads/x.txt", name: "x.txt", mimeType: "text/plain", hostId: "host_1" },
      { type: "localImage", path: "/uploads/a.png", name: "a.png", sourceProjectId: "proj" },
    ],
  } as any;
  assert.deepEqual(draftToInput(draft), [
    {
      type: "text",
      text: "см. @plan и @x.txt",
      mentions: [
        { start: 4, end: 9, resource: { label: "plan", kind: "plugin", pluginId: "tasks", icon: null, itemId: "task:T-1" } },
        { start: 12, end: 18, resource: { label: "x.txt", kind: "attachment", path: "/uploads/x.txt" } },
      ],
    },
    { type: "localFile", path: "/uploads/x.txt", hostId: "host_1", name: "x.txt", mimeType: "text/plain" },
    { type: "localImage", path: "/uploads/a.png", sourceProjectId: "proj" },
  ]);
});

test("an empty draft sends nothing; missing pickers add no execution fields", () => {
  assert.equal(backgroundSendRequest("thr_1", { text: "   ", mentions: [], attachments: [] } as any, null), null);
  assert.deepEqual(backgroundSendRequest("thr_1", { text: "hi", mentions: [], attachments: [] } as any, null), {
    threadId: "thr_1",
    mode: "queue-if-active",
    input: [{ type: "text", text: "hi", mentions: [] }],
  });
});
