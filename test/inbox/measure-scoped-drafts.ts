import { createInboxSend } from "@/inbox/send";
import type { Draft } from "@/inbox/types";
import { drafts } from "@/test/inbox/draft-fixture";
import { readJson } from "@/test/read-body";

async function measure(staged: boolean) {
  const f = await drafts(staged);
  try {
    const project = staged ? f.project() : undefined;
    const send = createInboxSend({ ...f, ...f.transport, stillOn() {} });
    const start = performance.now();
    for (let i = 0; i < 100; i++) {
      const draft = project
        ? (await readJson<{ data: Draft }>(await f.call(project, "POST", "/drafts", f.input))).data
        : await f.store.createDraft(f.input);
      const seen = { revision: draft.revision, attachments: [] };
      if (project) {
        await f.call(project, "POST", "/drafts/:uuid/send", seen, draft.uuid);
      } else {
        await send(draft.uuid, async () => seen);
      }
    }
    if (f.sink.length !== 100) {
      throw new Error("Missing handoff");
    }
    console.log({ staged, ms: Math.round(performance.now() - start) });
  } finally {
    f.close();
  }
}
for (const staged of [false, true, true, false, false, true]) {
  await measure(staged);
}
