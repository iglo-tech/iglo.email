import { afterAll, beforeAll, expect, test } from "bun:test";
import { mail, TEAM } from "@/test/inbox/mail";
import { wired } from "@/test/inbox/wired";
import type { Wired } from "@/test/inbox/wired";
import type { Mailbox, RetroSweepPreview, RetroSweepResult, SpamSample } from "@/inbox/types";

// Retro-sweep of existing conversations (#405), legacy mode: preview judges stored
// inbox/archive mail and moves nothing; apply re-judges each named conversation at execution
// time and files the still-matching ones in spam through the thread patch. A conversation
// that stopped matching (trusted in between), gained a draft, or — legacy whole-conversation
// folders — only partly matches is skipped, the last counted skipped_mixed.

let f: Wired;
let team: Mailbox;
beforeAll(async () => {
  f = await wired({ alone: true });
  team = await f.mailbox("main", TEAM);
});
afterAll(async () => {
  const { failures } = f;
  await f.close();
  expect(failures).toEqual([]);
});

let seq = 0;
const verified = { spam: "PASS", virus: "PASS", spf: "PASS", dkim: "PASS", dmarc: "PASS" };

interface MailFields {
  id?: string;
  from?: string;
  to?: string;
  subject?: string;
  headers?: Array<string> | undefined;
  text?: string;
}

async function deliver(fields: MailFields, verdicts: Record<string, string> = verified) {
  seq += 1;
  const raw = mail({
    id: fields.id ?? `sweep-${seq}@example.net`,
    from: fields.from ?? "Ana <ana@example.net>",
    to: fields.to ?? TEAM,
    subject: fields.subject ?? "Question",
    headers: fields.headers ?? [],
    text: fields.text ?? "Hi there",
  });
  return f.deliver("main", team.uuid, raw, { verdicts });
}

/** A brand impersonation that delivery (shadow) records but does not move. */
async function brandSpam(tag: string) {
  return deliver(
    {
      id: `brand-${tag}@example.net`,
      from: `PayPal Security <alert@${tag}.evil.example>`,
      subject: `Your ${tag} account is limited`,
      text: "Verify now or lose access.",
    },
    { ...verified, dmarc: "FAIL" },
  );
}

async function move(thread: string, folder: string) {
  const answer = await f.app("main", "PATCH", "/threads", { uuids: [thread], folder });
  expect(answer.status, answer.text).toBe(200);
}

function folderOf(thread: string) {
  return f.threads("main", "?view=spam&limit=100").then(async (spam) => {
    if (spam.some((one) => one.uuid === thread)) {
      return "spam";
    }
    for (const view of ["inbox", "archive", "trash"]) {
      const found = (await f.threads("main", `?view=${view}&limit=100`)).some(
        (one) => one.uuid === thread,
      );
      if (found) {
        return view;
      }
    }
    return null;
  });
}

async function spamSamples() {
  return (await f.app<Array<SpamSample>>("main", "GET", "/spam-samples")).data;
}

async function waveSample() {
  return (await spamSamples()).find((one) => one.address === "marketer@wave.example");
}

const preview = (body: Record<string, unknown> = {}) =>
  f.app<RetroSweepPreview>("main", "POST", "/retro-sweep/preview", body);
const apply = (body: Record<string, unknown>) =>
  f.app<RetroSweepResult>("main", "POST", "/retro-sweep/apply", body);

async function ruleHits(rule: string) {
  return (await preview({ rules: [rule] })).data.hits.map((one) => one.thread_uuid);
}

test("preview lists hits with sender, subject, date and rules, and moves nothing", async () => {
  const spammy = await brandSpam("preview");
  const legit = await deliver({ subject: "Lunch on Friday?" });
  const before = (await f.threads("main", "?view=inbox&limit=100")).map((one) => ({
    uuid: one.uuid,
    folder: one.folder,
    unread: one.unread_count,
  }));

  const answer = await preview({ rules: ["brand-impersonation"] });
  expect(answer.status, answer.text).toBe(200);
  expect(answer.data.skipped_rules).toEqual([]);
  const hit = answer.data.hits.find((one) => one.thread_uuid === spammy.thread);
  expect(hit).toMatchObject({
    thread_uuid: spammy.thread,
    message_uuids: [spammy.message],
    sender: { name: "PayPal Security", address: "alert@preview.evil.example" },
    subject: "Your preview account is limited",
    rule_ids: ["brand-impersonation"],
  });
  expect(hit?.message_at).toBeTruthy();
  expect(answer.data.hits.some((one) => one.thread_uuid === legit.thread)).toBe(false);

  // Nothing moved: same folders, same unread counts.
  const after = (await f.threads("main", "?view=inbox&limit=100")).map((one) => ({
    uuid: one.uuid,
    folder: one.folder,
    unread: one.unread_count,
  }));
  expect(after).toEqual(before);
  expect(await folderOf(spammy.thread)).toBe("inbox");
});

test("excluded rules come back skipped with a reason; an unknown rule is 400", async () => {
  await brandSpam("excluded");
  const answer = await preview({
    rules: ["volume-address", "bulk-archive", "brand-impersonation"],
  });
  expect(answer.status, answer.text).toBe(200);
  expect(answer.data.skipped_rules).toEqual([
    {
      rule: "volume-address",
      reason: "volume rules judge the current 24-hour sending rate, not stored history",
    },
    {
      rule: "bulk-archive",
      reason: "the List-Unsubscribe and Precedence headers are not stored with the message",
    },
  ]);
  // The evaluable rule in the same request still ran.
  expect(answer.data.hits.some((one) => one.subject.includes("excluded"))).toBe(true);

  // Only excluded rules asked for: no hits, just the skipped answer.
  const onlyExcluded = await preview({ rules: ["volume-domain"] });
  expect(onlyExcluded.status, onlyExcluded.text).toBe(200);
  expect(onlyExcluded.data.hits).toEqual([]);
  expect(onlyExcluded.data.skipped_rules.map((one) => one.rule)).toEqual(["volume-domain"]);

  for (const body of [{ rules: ["no-such-rule"] }, { rules: "brand-impersonation" }]) {
    const refused = await preview(body);
    expect({ body, status: refused.status }).toEqual({ body, status: 400 });
  }
  const refused = await apply({ threads: ["missing"], rules: ["no-such-rule"] });
  expect(refused.status).toBe(400);
});

test("apply files the matching conversation in spam, and Not spam brings it back", async () => {
  const spammy = await brandSpam("apply");
  const legit = await deliver({ subject: "Apply legit" });

  const acted = await apply({
    threads: [spammy.thread, legit.thread],
    rules: ["brand-impersonation"],
  });
  expect(acted.status, acted.text).toBe(200);
  expect(acted.data).toEqual({ moved: 1, skipped: 1, skipped_mixed: 0 });
  expect(await folderOf(spammy.thread)).toBe("spam");
  expect(await folderOf(legit.thread)).toBe("inbox");

  // Applying again re-judges: the conversation is in spam now, so nothing matches.
  const again = await apply({ threads: [spammy.thread], rules: ["brand-impersonation"] });
  expect(again.data).toEqual({ moved: 0, skipped: 1, skipped_mixed: 0 });

  await move(spammy.thread, "inbox");
  expect(await folderOf(spammy.thread)).toBe("inbox");
});

test("a sender trusted between preview and apply is skipped, not moved on the preview's word", async () => {
  const spammy = await brandSpam("trusted");
  const seen = await preview({ rules: ["brand-impersonation"] });
  expect(seen.data.hits.some((one) => one.thread_uuid === spammy.thread)).toBe(true);

  const marked = await f.app("main", "POST", "/contacts/trust", {
    mailbox: team.uuid,
    address: "alert@trusted.evil.example",
    trusted: true,
  });
  expect(marked.status, marked.text).toBe(200);

  const acted = await apply({ threads: [spammy.thread], rules: ["brand-impersonation"] });
  expect(acted.data).toEqual({ moved: 0, skipped: 1, skipped_mixed: 0 });
  expect(await folderOf(spammy.thread)).toBe("inbox");
});

test("a mixed legacy conversation is skipped whole as skipped_mixed", async () => {
  const spammy = await brandSpam("mixed");
  const legitReply = await deliver({
    id: "mixed-reply@example.net",
    from: "Bea <bea@example.org>",
    subject: "Re: Your mixed account is limited",
    headers: ["In-Reply-To: <brand-mixed@example.net>", "References: <brand-mixed@example.net>"],
  });
  expect(legitReply.thread).toBe(spammy.thread);

  const seen = await preview({ rules: ["brand-impersonation"] });
  const hit = seen.data.hits.find((one) => one.thread_uuid === spammy.thread);
  expect(hit?.message_uuids).toEqual([spammy.message]);

  const acted = await apply({ threads: [spammy.thread], rules: ["brand-impersonation"] });
  expect(acted.data).toEqual({ moved: 0, skipped: 1, skipped_mixed: 1 });
  expect(await folderOf(spammy.thread)).toBe("inbox");
});

test("a conversation with a draft is protected from preview and apply", async () => {
  const spammy = await brandSpam("drafted");
  const draft = await f.app("main", "POST", "/drafts", {
    mailbox: team.uuid,
    from: TEAM,
    to: [{ name: "P", address: "alert@drafted.evil.example" }],
    cc: [],
    bcc: [],
    subject: "Re: Your drafted account is limited",
    html: "<p>Draft</p>",
    reply_to_message: spammy.message,
  });
  expect(draft.status, draft.text).toBe(200);

  const seen = await preview({ rules: ["brand-impersonation"] });
  expect(seen.data.hits.some((one) => one.thread_uuid === spammy.thread)).toBe(false);
  const acted = await apply({ threads: [spammy.thread], rules: ["brand-impersonation"] });
  expect(acted.data).toEqual({ moved: 0, skipped: 1, skipped_mixed: 0 });
  expect(await folderOf(spammy.thread)).toBe("inbox");
});

function withAttachment(id: string, filename: string, contentType: string, body: string) {
  return [
    `From: Bea <bea-${id}@example.org>`,
    `To: ${TEAM}`,
    "Subject: Attachment inside",
    `Message-ID: <att-${id}@example.net>`,
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="sweep-boundary"',
    "",
    "--sweep-boundary",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "See attached.",
    "--sweep-boundary",
    `Content-Type: ${contentType}`,
    `Content-Disposition: attachment; filename="${filename}"`,
    "",
    body,
    "--sweep-boundary--",
    "",
  ].join("\r\n");
}

test("dangerous attachments: the extension signal sweeps, the HTML link scan does not (v1)", async () => {
  const exe = await f.deliver(
    "main",
    team.uuid,
    withAttachment("exe", "invoice.exe", "application/octet-stream", "TVqQ"),
    { verdicts: verified },
  );
  const html = await f.deliver(
    "main",
    team.uuid,
    withAttachment(
      "html",
      "page.html",
      "text/html",
      '<a href="https://evil.example.test/steal">open</a>',
    ),
    { verdicts: verified },
  );

  const seen = await preview({ rules: ["dangerous-attachment"] });
  expect(seen.data.hits.map((one) => one.thread_uuid)).toContain(exe.thread);
  expect(seen.data.hits.map((one) => one.thread_uuid)).not.toContain(html.thread);

  const acted = await apply({
    threads: [exe.thread, html.thread],
    rules: ["dangerous-attachment"],
  });
  expect(acted.data).toEqual({ moved: 1, skipped: 1, skipped_mixed: 0 });
  expect(await folderOf(exe.thread)).toBe("spam");
  expect(await folderOf(html.thread)).toBe("inbox");
});

test("spam-memory sweeps a replayed template without counting another sample hit", async () => {
  const seed = await deliver({
    id: "seed-template@example.net",
    from: "Wave <marketer@wave.example>",
    subject: "Website design and redesign for your firm",
    text: "We rebuild websites that convert.",
  });
  await move(seed.thread, "spam");
  expect(await waveSample()).toMatchObject({ hits: 0 });

  const replay = await deliver({
    id: "replay-template@example.net",
    from: "Wave <marketer@wave.example>",
    subject: "Website design and redesign for your firm",
    text: "We rebuild websites that convert.",
  });
  // Delivery already counted its one hit on the sample (shadow mode still counts).
  expect(await waveSample()).toMatchObject({ hits: 1 });
  expect(await folderOf(replay.thread)).toBe("inbox");

  const seen = await preview({ rules: ["spam-memory"] });
  expect(seen.data.hits.map((one) => one.thread_uuid)).toContain(replay.thread);
  // Preview peeks: no second hit counted, no folder touched.
  expect(await waveSample()).toMatchObject({ hits: 1 });
  expect(await folderOf(replay.thread)).toBe("inbox");

  const acted = await apply({ threads: [replay.thread], rules: ["spam-memory"] });
  expect(acted.data).toEqual({ moved: 1, skipped: 0, skipped_mixed: 0 });
  expect(await folderOf(replay.thread)).toBe("spam");
  expect(await waveSample()).toMatchObject({ hits: 1 });
});

test("preview needs inbox:get, apply needs inbox:send, on the project mount", async () => {
  const spammy = await brandSpam("guarded");
  const reader = await f.apiUser("main", ["inbox:get"]);

  const seen = await f.project<RetroSweepPreview>(
    "main",
    "POST",
    "/api/inbox/retro-sweep/preview",
    { rules: ["brand-impersonation"] },
    reader,
  );
  expect(seen.status, seen.text).toBe(200);
  expect(seen.data.hits.some((one) => one.thread_uuid === spammy.thread)).toBe(true);

  const refused = await f.project(
    "main",
    "POST",
    "/api/inbox/retro-sweep/apply",
    { threads: [spammy.thread], rules: ["brand-impersonation"] },
    reader,
  );
  expect(refused.status).toBe(403);
  expect(await folderOf(spammy.thread)).toBe("inbox");

  const sender = await f.apiUser("main", ["inbox:send"]);
  const acted = await f.project<RetroSweepResult>(
    "main",
    "POST",
    "/api/inbox/retro-sweep/apply",
    { threads: [spammy.thread], rules: ["brand-impersonation"] },
    sender,
  );
  expect(acted.status, acted.text).toBe(200);
  expect(acted.data).toEqual({ moved: 1, skipped: 0, skipped_mixed: 0 });
  expect(await folderOf(spammy.thread)).toBe("spam");
});

test("the full rules judge stored history as delivery judged it, live marker included", async () => {
  // unknown-unverified, delivered live with an empty verdicts object: delivery judged it
  // unchecked-live (a shadow hit, folder unchanged), and the durable live marker stored
  // with the verdicts — not their emptiness — is what the sweep reads back (#405 review).
  const unchecked = await deliver(
    { from: "Snake <snake@unchecked.example>", subject: "Quarterly copy for your files" },
    {},
  );
  const dmarc = await deliver(
    { from: "Dana <dana@dmarcfail.example>", subject: "Renewal notice inside" },
    { ...verified, dmarc: "FAIL" },
  );
  const bothFail = await deliver(
    { from: "Eve <eve@bothfail.example>", subject: "Delivery notice inside" },
    { spam: "PASS", virus: "PASS", spf: "FAIL", dkim: "FAIL", dmarc: "PASS" },
  );
  const homoglyph = await deliver(
    {
      from: "Fay <fay@lookalike.example>",
      // "Notice" with Cyrillic о and е inside one word.
      subject: "N\u043Etic\u0435 about your bill",
    },
    verified,
  );
  const pureCyrillic = await deliver(
    {
      from: "Gleb <gleb@example.org>",
      subject: "\u0421\u0447\u0451\u0442 \u0437\u0430 \u0442\u0435\u043B\u0435\u0444\u043E\u043D",
    },
    verified,
  );
  // An import carries no verdicts and was never judged live: unknown-unverified abstains.
  const imported = await f.deliver(
    "main",
    team.uuid,
    mail({
      id: "imported-sweep@example.net",
      from: "Ivy <ivy@imported.example>",
      subject: "Imported invoice copy",
    }),
    { imported: true },
  );

  expect(await ruleHits("unknown-unverified")).toContain(unchecked.thread);
  expect(await ruleHits("unknown-unverified")).not.toContain(imported.thread);
  expect(await ruleHits("dmarc-fail-unknown")).toContain(dmarc.thread);
  expect(await ruleHits("spf-dkim-both-fail")).toContain(bothFail.thread);
  expect(await ruleHits("homoglyph-subject")).toContain(homoglyph.thread);
  expect(await ruleHits("homoglyph-subject")).not.toContain(pureCyrillic.thread);

  const acted = await apply({ threads: [unchecked.thread], rules: ["unknown-unverified"] });
  expect(acted.data).toEqual({ moved: 1, skipped: 0, skipped_mixed: 0 });
  expect(await folderOf(unchecked.thread)).toBe("spam");
});

test("more than 200 conversations apply in batches", async () => {
  const threads: Array<string> = [];
  for (let at = 0; at < 205; at++) {
    const one = await deliver(
      {
        id: `bulk-${at}@example.net`,
        from: "PayPal Security <alert@bulk.evil.example>",
        subject: `Bulk ${at} account is limited`,
        text: "Verify now or lose access.",
      },
      { ...verified, dmarc: "FAIL" },
    );
    threads.push(one.thread);
  }
  const seen = await preview({ rules: ["brand-impersonation"] });
  const mine = seen.data.hits.filter((one) => threads.includes(one.thread_uuid));
  expect(mine).toHaveLength(205);

  const acted = await apply({
    threads: mine.map((one) => one.thread_uuid),
    rules: ["brand-impersonation"],
  });
  expect(acted.data).toEqual({ moved: 205, skipped: 0, skipped_mixed: 0 });
  expect((await f.thread("main", threads[0]!)).folder).toBe("spam");
});

// Last: the hold stays on the shared fixture for the rest of the file.
test("preview and apply refuse while the project restore hold is on, as in shared mode", async () => {
  const spammy = await brandSpam("held");
  f.hold("main");
  const seen = await f.project("main", "POST", "/api/inbox/retro-sweep/preview", {
    rules: ["brand-impersonation"],
  });
  expect(seen.status).toBe(503);
  const acted = await f.project("main", "POST", "/api/inbox/retro-sweep/apply", {
    threads: [spammy.thread],
    rules: ["brand-impersonation"],
  });
  expect(acted.status).toBe(503);
});
