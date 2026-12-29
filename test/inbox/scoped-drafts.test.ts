import { createDelivery } from "@/inbox/deliver";
import { beforeEach, afterEach, test, expect } from "bun:test";
import { historicalNativeEvidence, readEvidence } from "@/inbox/evidence";
import type { InboxScope } from "@/inbox/scope";
import { ScopedInboxReads } from "@/inbox/scoped-reads";
import type { Draft, DraftCreate } from "@/inbox/types";
import { placeRestoreHold } from "@/settings/hold";
import { drafts, owner, primary, alias } from "@/test/inbox/draft-fixture";
import { readJson } from "@/test/read-body";

const failure = (p: Promise<unknown>) => p.catch((error: unknown) => error);
let f: Awaited<ReturnType<typeof drafts>>;
beforeEach(async () => {
  f = await drafts();
});
afterEach(() => f.close());
const edit = "/drafts/:uuid",
  send = edit + "/send",
  files = edit + "/attachments/:attachment";
async function create(scope: InboxScope, extra: Partial<DraftCreate> = {}) {
  return (
    await readJson<{ data: Draft }>(
      await f.call(scope, "POST", "/drafts", { ...f.input, ...extra }),
    )
  ).data;
}
function seen(draft: Draft) {
  return { revision: draft.revision, attachments: draft.attachments.map((a) => a.uuid) };
}
test("zero projects, no From, exact owner opt-in, suppression and restore hold", async () => {
  const blank = await create(owner, { from: "" });
  expect(await failure(f.call(owner, "POST", send, seen(blank), blank.uuid))).toMatchObject({
    status: 400,
  });
  const draft = await create(owner, { from: primary });
  const attempt = () => f.call(owner, "POST", send, seen(draft), draft.uuid);
  expect(await failure(attempt())).toMatchObject({ status: 403 });
  f.state.configured = true;
  f.state.blocked = true;
  expect(await failure(attempt())).toMatchObject({ status: 400 });
  expect(f.sink).toHaveLength(0);
  f.state.blocked = false;
  await attempt();
  await attempt();
  expect(f.sink).toEqual(["From: " + primary + "\r\n\r\n"]);
  const held = await create(owner, { from: primary });
  placeRestoreHold(f.db, "2026-01-01");
  expect(await failure(f.call(owner, "POST", send, seen(held), held.uuid))).toMatchObject({
    status: 503,
  });
  expect(f.store.draft(held.uuid).from).toBe(primary);
});
test("From is scoped, source constraints survive deletion and assignment splits", async () => {
  const project = f.project();
  const reads = new ScopedInboxReads(f.db, project);
  const source = await create(owner, { from: primary });
  expect(await failure(create(project, { reply_to_message: source.uuid }))).toMatchObject({
    status: 404,
  });
  expect(await failure(create(project, { from: primary }))).toMatchObject({ status: 404 });
  const reply = await create(owner, { reply_to_message: source.uuid });
  expect(reads.message(reply.uuid)).toBeNull();
  expect(historicalNativeEvidence(f.db, reply.uuid)).toBeNull();
  await f.call(owner, "DELETE", edit, seen(source), source.uuid);
  if (project.kind === "owner") {
    throw new Error("project");
  }
  f.assign("unmapped.test", project.id);
  expect(reads.message(reply.uuid)?.reply_to_message).toBeNull();
  expect(reads.message(reply.uuid)?.from.address).toBe(alias);
  f.assign("unmapped.test", null);
  expect(reads.message(reply.uuid)).toBeNull();
  const draft = await create(project);
  expect(historicalNativeEvidence(f.db, draft.uuid)?.matches).toEqual([{ recipient: alias }]);
  const fields = { ...f.input, revision: draft.revision, from: primary };
  expect(await failure(f.call(project, "PUT", edit, fields, draft.uuid))).toMatchObject({
    status: 404,
  });
  const old = new ScopedInboxReads(f.db, owner).revision();
  const result = await f.call(owner, "PUT", edit, fields, draft.uuid);
  expect(result.headers.get("X-Inbox-Revision")).not.toBe(old);
  expect(reads.message(draft.uuid)).toBeNull();
  expect(await failure(f.call(owner, "PUT", edit, fields, draft.uuid, "", 0, old))).toMatchObject({
    status: 409,
  });
});
test("pending file operations reject stale drafts, transferred domains and foreign files", async () => {
  const project = f.project();
  const draft = await create(project);
  const hidden = await create(owner, { from: primary });
  const part = crypto.randomUUID();
  await f.call(owner, "PUT", files, {}, hidden.uuid, part, hidden.revision);
  for (const method of ["PUT", "DELETE"]) {
    expect(
      await failure(f.call(project, method, files, {}, draft.uuid, part, draft.revision)),
    ).toMatchObject({ status: 404 });
    expect(
      await failure(
        f.call(project, method, files, {}, draft.uuid, crypto.randomUUID(), draft.revision - 1),
      ),
    ).toMatchObject({ status: 409 });
  }
  f.state.upload = () => f.assign("mapped.test", null);
  expect(
    await failure(
      f.call(project, "PUT", files, {}, draft.uuid, crypto.randomUUID(), draft.revision),
    ),
  ).toMatchObject({ status: 409 });
  expect(f.store.draft(draft.uuid).attachments).toHaveLength(0);
});
test("a transfer during encoding refuses the claim, an ambiguous outcome is not retried", async () => {
  const project = f.project();
  const draft = await create(project);
  const attempt = () => f.call(project, "POST", send, seen(draft), draft.uuid);
  f.state.encode = () => f.assign("mapped.test", null);
  expect(await failure(attempt())).toMatchObject({ status: 409 });
  expect(f.sink).toHaveLength(0);
  expect(f.store.draft(draft.uuid).revision).toBe(draft.revision);
  if (project.kind === "owner") {
    throw new Error("project");
  }
  f.assign("mapped.test", project.id);
  f.state.encode = () => {};
  f.state.unknown = true;
  await attempt();
  await attempt();
  expect(f.sink).toHaveLength(1);
  expect(f.store.message(draft.uuid)?.status).toBe("unknown");
  const copy = await readJson<{ data: Draft }>(
    await f.call(project, "POST", "/messages/:uuid/resend", {}, draft.uuid),
  );
  expect(copy.data.from).toBe(alias);
  expect(readEvidence(f.db, copy.data.uuid).sources).toHaveLength(2);
});

test("choosing From while an owner upload is in progress invalidates the upload", async () => {
  const project = f.project();
  const blank = await create(owner, { from: "" });
  f.state.upload = async () => {
    await f.call(owner, "PUT", edit, { ...f.input, revision: blank.revision }, blank.uuid);
  };
  const outcome = await failure(
    f.call(owner, "PUT", files, {}, blank.uuid, crypto.randomUUID(), blank.revision),
  );
  expect(outcome).toMatchObject({ status: 409 });
  expect(new ScopedInboxReads(f.db, project).message(blank.uuid)?.attachments).toEqual([]);
});

test("forwarded files keep uncertain source access after a From edit and deletion", async () => {
  const project = f.project();
  const source = await create(owner, { from: "" });
  await f.call(owner, "PUT", files, {}, source.uuid, crypto.randomUUID(), source.revision);
  const forwarded = await create(owner, { from: "", forward_message: source.uuid });
  expect(forwarded.attachments).toHaveLength(1);
  await f.call(owner, "DELETE", edit, seen(f.store.draft(source.uuid)), source.uuid);
  await f.call(owner, "PUT", edit, { ...f.input, revision: forwarded.revision }, forwarded.uuid);
  expect(new ScopedInboxReads(f.db, project).message(forwarded.uuid)).toBeNull();
  expect(
    await failure(f.call(project, "POST", send, seen(forwarded), forwarded.uuid)),
  ).toMatchObject({ status: 404 });
  expect(
    await failure(f.call(project, "POST", "/drafts", { ...f.input, project_id: "alpha" })),
  ).toMatchObject({ status: 400 });
});

test("revoked policy and late hold stop a send before claim", async () => {
  const draft = await create(owner, { from: primary });
  const attempt = () => f.call(owner, "POST", send, seen(draft), draft.uuid);
  f.state.configured = true;
  f.state.render = () => {
    f.state.configured = false;
  };
  expect(await failure(attempt())).toMatchObject({ status: 403 });
  f.state.configured = true;
  f.state.render = () => {
    f.state.held = true;
  };
  expect(await failure(attempt())).toMatchObject({ status: 503 });
  expect(f.sink).toHaveLength(0);
  expect(f.store.draft(draft.uuid).revision).toBe(draft.revision);
});

test("conflicting receipt proof withdraws all copies even after an intermediate draft is deleted", async () => {
  const project = f.project();
  const reads = new ScopedInboxReads(f.db, project);
  const raw = Buffer.from(
    "From: a@away.test\r\nTo: team@mapped.test\r\nSubject: Receipt\r\nMessage-ID: <receipt@away.test>\r\n\r\nHello",
  );
  const deliver = createDelivery(f.store);
  const receive = (recipient: string) =>
    deliver(raw, {
      mailbox: f.input.mailbox,
      imported: true,
      evidence: {
        origin: "fixture",
        reason: "signed",
        state: "complete",
        digest: Bun.SHA256.hash(raw, "hex"),
        source: recipient,
        matches: [{ recipient }],
      },
    });
  const source = await receive(alias);
  const answer = await create(project, { reply_to_message: source.message });
  const forwarded = await create(project, { forward_message: answer.uuid });
  const middle = await create(project, { forward_message: source.message });
  const survivor = await create(project, { forward_message: middle.uuid });
  await f.call(project, "DELETE", edit, seen(middle), middle.uuid);
  expect(reads.message(survivor.uuid)?.forward_message).toBeNull();
  const next = await create(project, { forward_message: survivor.uuid });
  const revision = reads.revision();
  expect(reads.message(forwarded.uuid)).not.toBeNull();
  await receive(primary);
  expect(reads.revision()).not.toBe(revision);
  expect(reads.message(survivor.uuid)).toBeNull();
  expect(reads.message(next.uuid)).toBeNull();
  expect(new ScopedInboxReads(f.db, owner).message(survivor.uuid)).not.toBeNull();
  expect(await failure(f.call(project, "POST", send, seen(next), next.uuid))).toMatchObject({
    status: 404,
  });
  expect(f.sink).toHaveLength(0);
  expect(reads.message(source.message)).toBeNull();
  expect(reads.message(answer.uuid)).toBeNull();
  expect(reads.message(forwarded.uuid)).toBeNull();
});

test("owner and mapped project racing for the same draft hand it off only once", async () => {
  const project = f.project();
  const draft = await create(project);
  const file = crypto.randomUUID();
  await f.call(project, "PUT", files, {}, draft.uuid, file, draft.revision);
  expect(await failure(f.call(owner, "POST", send, seen(draft), draft.uuid))).toMatchObject({
    status: 409,
  });
  const submitted = { revision: draft.revision, attachments: [file] };
  const outcomes = await Promise.all(
    [owner, project].map((scope) => f.call(scope, "POST", send, submitted, draft.uuid)),
  );
  expect(outcomes.map((r) => r.status)).toEqual([200, 200]);
  expect(f.sink).toEqual(["From: " + alias + "\r\n\r\nsecret"]);
  expect(new ScopedInboxReads(f.db, project).message(draft.uuid)?.status).toBe("sent");
});
