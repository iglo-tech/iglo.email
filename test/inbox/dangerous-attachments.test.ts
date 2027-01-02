// #407: the rule `dangerous-attachment` — an executable or script attachment by its final
// extension, or an HTML/SVG attachment with an http(s) href/src link, from a sender outside the
// trusted tier in the mailbox and no reply by references, files spam and blocks downloads in
// enforce (attachments and the raw source answer 403, under their own flag beside the verdicts)
// and only records a hit in shadow. Deliveries go through createDelivery with the production
// registry, so the defaults are the ones operators get. Verdict fixtures carry SPF and DKIM
// passes so the #408/#410 rules stay out; only this rule can fire.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "@/db/connection";
import { runMigrations, instanceMigrations, productionMigrations } from "@/db/migrations";
import { dangerousAttachmentReason } from "@/inbox/dangerous-attachments";
import { createDelivery } from "@/inbox/deliver";
import type { DeliveryMeta } from "@/inbox/deliver";
import { filterModesOf } from "@/inbox/filter";
import type { FilterMode } from "@/inbox/filter";
import type { FilterHit } from "@/inbox/types";
import { InboxStore } from "@/inbox/store";
import { ScopedInboxReads } from "@/inbox/scoped-reads";
import { createInstanceSettings } from "@/settings/instance";
import { must } from "@/invariant";
import { HttpError } from "@/server/response";
import { TestClock } from "@/test/server/fixture";

const address = "team@example.com";
const ana = "ana@sender.example";
const bob = "bob@sender.example";
// SPF and DKIM pass, DMARC produced no result: `unknown-unverified` sees a verified sender and
// the #410 rules pass, so only the dangerous-attachment rule can fire.
const verified = { spf: "PASS", dkim: "PASS" };

let store: InboxStore,
  deliver: ReturnType<typeof createDelivery>,
  clock: TestClock,
  dir: string,
  db: ReturnType<typeof openDatabase>,
  mailbox: string,
  modes: Record<string, FilterMode>;

interface AttachmentSpec {
  readonly filename: string;
  readonly contentType?: string;
  readonly body: string | Uint8Array;
}

const base64 = (body: string | Uint8Array) =>
  Buffer.from(body)
    .toString("base64")
    .replaceAll(/.{1,76}/g, "$&\r\n");
const raw = (
  id: string,
  from: string,
  subject: string,
  attachments: ReadonlyArray<AttachmentSpec> = [],
  headers = "",
) => {
  const mime = attachments.length
    ? 'MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="b407"\r\n'
    : "";
  const body = attachments.length
    ? `--b407\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nHello\r\n${attachments
        .map(
          (part) =>
            `--b407\r\nContent-Type: ${part.contentType ?? "application/octet-stream"}; name="${part.filename}"\r\n` +
            `Content-Disposition: attachment; filename="${part.filename}"\r\n` +
            `Content-Transfer-Encoding: base64\r\n\r\n${base64(part.body)}\r\n`,
        )
        .join("")}--b407--\r\n`
    : "Hello";
  return Buffer.from(
    `From: ${from}\r\nTo: ${address}\r\nSubject: ${subject}\r\nMessage-ID: <${id}>\r\n${mime}${headers}\r\n${body}`,
  );
};
const send = (
  id: string,
  from: string,
  subject: string,
  attachments: ReadonlyArray<AttachmentSpec> = [],
  meta: Partial<DeliveryMeta> = {},
  headers = "",
) => deliver(raw(id, from, subject, attachments, headers), { mailbox, ...meta });
const at = () => clock.now().toISOString();
const hit = (reason: string, mode: "shadow" | "enforce" = "enforce"): FilterHit => ({
  rule: "dangerous-attachment",
  mode,
  action: "spam",
  reason,
  at: at(),
});
const extReason = (filename: string) => `attachment "${filename}" has a dangerous extension`;
const htmlReason = (filename: string) =>
  `attachment "${filename}" is HTML or SVG with an external link`;
const exe = (filename = "invoice.exe"): AttachmentSpec => ({ filename, body: "MZ fake binary" });

function refused(run: () => unknown): number {
  try {
    run();
    return 0;
  } catch (error) {
    return error instanceof HttpError ? error.status : -1;
  }
}
async function downloads(message: string) {
  const stored = must(store.message(message), "message");
  for (const file of stored.attachments) {
    await new Response(store.attachment(file.uuid).stream).bytes();
  }
  await new Response(store.raw(message)).bytes();
}
function downloadsRefused(message: string) {
  const stored = must(store.message(message), "message");
  expect(refused(() => store.raw(message))).toBe(403);
  for (const file of stored.attachments) {
    expect(refused(() => store.attachment(file.uuid))).toBe(403);
  }
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "inbox-dangerous-attachments-"));
  db = openDatabase(dir);
  clock = new TestClock();
  runMigrations(db, dir, clock, productionMigrations);
  store = new InboxStore(db, dir, clock);
  await store.prepare();
  modes = { "dangerous-attachment": "enforce" };
  // No rules override: the production registry, with modes read like the wired instances do.
  deliver = createDelivery(store, undefined, undefined, { modes: () => modes });
  mailbox = store.saveMailbox({ address }).uuid;
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test("a fresh instance runs the rule in shadow, moving nothing, downloads stay normal", async () => {
  const settingsDir = mkdtempSync(join(dir, "settings-"));
  const settingsDb = openDatabase(settingsDir);
  runMigrations(settingsDb, settingsDir, clock, instanceMigrations);
  const settings = createInstanceSettings(settingsDb, clock);
  try {
    expect(settings.read()["inbox.filter.rules"]).toEqual({});

    const wired = createDelivery(store, undefined, undefined, {
      modes: () => filterModesOf(settings.read()["inbox.filter.rules"]),
    });
    const shadowed = await wired(raw("fresh@sender.example", `Ana <${ana}>`, "Invoice", [exe()]), {
      mailbox,
      verdicts: verified,
    });
    expect(shadowed.push).not.toBeNull();
    expect(store.thread(shadowed.thread)?.folder).toBe("inbox");
    expect(store.message(shadowed.message)).toMatchObject({
      has_virus: false,
      has_dangerous_attachment: false,
      filter_hits: [hit(extReason("invoice.exe"), "shadow")],
    });
    await downloads(shadowed.message);

    // Switching the rule on takes effect at the next delivery, with no restart.
    settings.update((current) => ({
      ...current,
      "inbox.filter.rules": { "dangerous-attachment": "enforce" },
    }));
    const enforced = await wired(raw("fresh2@sender.example", `Ana <${ana}>`, "Invoice", [exe()]), {
      mailbox,
      verdicts: verified,
    });
    expect(enforced.push).toBeNull();
    expect(store.thread(enforced.thread)?.folder).toBe("spam");
    expect(store.message(enforced.message)).toMatchObject({
      has_virus: false,
      has_dangerous_attachment: true,
      filter_hits: [hit(extReason("invoice.exe"))],
    });
    downloadsRefused(enforced.message);
  } finally {
    settings.close();
    settingsDb.close();
  }
});

test("every listed extension fires from an unknown sender; the final extension decides", async () => {
  for (const extension of ["exe", "scr", "bat", "cmd", "ps1", "vbs", "js", "hta", "iso", "img"]) {
    const filename = `invoice.${extension}`;
    const delivery = await send(
      `ext-${extension}@sender.example`,
      `Ana <${ana}>`,
      "Invoice",
      [exe(filename)],
      { verdicts: verified },
    );
    expect(delivery.push, filename).toBeNull();
    expect(store.thread(delivery.thread)?.folder, filename).toBe("spam");
    expect(store.message(delivery.message), filename).toMatchObject({
      has_dangerous_attachment: true,
      filter_hits: [hit(extReason(filename))],
    });
    downloadsRefused(delivery.message);
  }

  // Case and the double extension: the final extension after the last dot decides.
  const upper = await send(
    "upper@sender.example",
    `Ana <${ana}>`,
    "Statement",
    [exe("statement.PDF.EXE")],
    { verdicts: verified },
  );
  expect(store.thread(upper.thread)?.folder).toBe("spam");
  expect(store.message(upper.message)?.filter_hits).toEqual([hit(extReason("statement.PDF.EXE"))]);

  // A trailing dot (or space, which the parser's plain() already trims) still fires: Windows
  // semantics strip both, so the executable is what would open.
  const dotted = await send(
    "dotted@sender.example",
    `Ana <${ana}>`,
    "Statement",
    [exe("statement.exe.")],
    { verdicts: verified },
  );
  expect(store.thread(dotted.thread)?.folder).toBe("spam");
  expect(store.message(dotted.message)?.filter_hits).toEqual([hit(extReason("statement.exe."))]);

  const spaced = await send(
    "spaced@sender.example",
    `Ana <${ana}>`,
    "Statement",
    [exe("statement.exe ")],
    { verdicts: verified },
  );
  expect(store.thread(spaced.thread)?.folder).toBe("spam");
  expect(store.message(spaced.message)?.filter_hits).toEqual([hit(extReason("statement.exe"))]);

  // A safe final extension passes, whatever came before it.
  for (const [id, filename] of [
    ["double-safe@sender.example", "statement.exe.pdf"],
    ["plain-pdf@sender.example", "statement.pdf"],
  ] as const) {
    const delivery = await send(id, `Ana <${ana}>`, "Statement", [exe(filename)], {
      verdicts: verified,
    });
    expect(delivery.push, filename).not.toBeNull();
    expect(store.thread(delivery.thread)?.folder, filename).toBe("inbox");
    expect(store.message(delivery.message), filename).toMatchObject({
      has_dangerous_attachment: false,
      filter_hits: [],
    });
    await downloads(delivery.message);
  }
  expect(store.unread(0).unread).toBe(2);
});

test("a trusted sender downloads normally in enforce, a merely seen one is judged", async () => {
  store.setSenderTrust({ mailbox, address: "billing@invoice-center.example", trusted: true });
  const trusted = await send(
    "trusted@foreign.example",
    "Billing <billing@invoice-center.example>",
    "Invoice",
    [exe()],
    { verdicts: verified },
  );
  expect(trusted.push).not.toBeNull();
  expect(store.thread(trusted.thread)?.folder).toBe("inbox");
  expect(store.message(trusted.message)).toMatchObject({
    has_dangerous_attachment: false,
    filter_hits: [],
  });
  await downloads(trusted.message);

  // One ordinary letter makes this sender seen in this mailbox, never trusted.
  const seed = await send(
    "seed@foreign.example",
    "Alerts <alerts@broker-login.example>",
    "Hello",
    [],
    {
      verdicts: verified,
    },
  );
  expect(store.thread(seed.thread)?.folder).toBe("inbox");
  expect(store.senderTier(mailbox, "alerts@broker-login.example")).toBe("seen");
  const seen = await send(
    "seen@foreign.example",
    "Alerts <alerts@broker-login.example>",
    "Invoice",
    [exe()],
    {
      verdicts: verified,
    },
  );
  expect(seen.push).toBeNull();
  expect(store.thread(seen.thread)?.folder).toBe("spam");
  expect(store.message(seen.message)).toMatchObject({
    has_dangerous_attachment: true,
    filter_hits: [hit(extReason("invoice.exe"))],
  });
  downloadsRefused(seen.message);
});

test("HTML and SVG attachments with external links fire; without links they pass", async () => {
  const firing: Array<[string, AttachmentSpec]> = [
    [
      "html-link@sender.example",
      {
        filename: "invoice.html",
        contentType: "text/html",
        body: '<html><body><a href="https://example.com/pay">Pay</a></body></html>',
      },
    ],
    // The content type alone qualifies it, whatever the file is called.
    [
      "html-by-type@sender.example",
      {
        filename: "page.bin",
        contentType: "text/html",
        body: "<p><img src='http://example.com/x.png'></p>",
      },
    ],
    [
      "svg-link@sender.example",
      {
        filename: "icon.svg",
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://example.com/icon.png"/></svg>',
      },
    ],
    // The extension alone qualifies it, and an unquoted href is still a link.
    [
      "htm-link@sender.example",
      {
        filename: "letter.htm",
        body: "<a href=https://example.com/x>Open</a>",
      },
    ],
  ];
  for (const [id, part] of firing) {
    const delivery = await send(id, `Ana <${ana}>`, "Invoice", [part], { verdicts: verified });
    expect(delivery.push, id).toBeNull();
    expect(store.thread(delivery.thread)?.folder, id).toBe("spam");
    expect(store.message(delivery.message), id).toMatchObject({
      has_dangerous_attachment: true,
      filter_hits: [hit(htmlReason(part.filename))],
    });
    downloadsRefused(delivery.message);
  }

  const passing: Array<[string, AttachmentSpec]> = [
    // A relative link is no external link, and an https address as plain text is not an href.
    [
      "html-plain@sender.example",
      {
        filename: "invoice.html",
        contentType: "text/html",
        body: '<html><body><a href="/pay">Pay</a><p>See https://example.com for details</p></body></html>',
      },
    ],
    // The xmlns address is not an href or src either.
    [
      "svg-plain@sender.example",
      {
        filename: "icon.svg",
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>',
      },
    ],
  ];
  for (const [id, part] of passing) {
    const delivery = await send(id, `Ana <${ana}>`, "Invoice", [part], { verdicts: verified });
    expect(delivery.push, id).not.toBeNull();
    expect(store.thread(delivery.thread)?.folder, id).toBe("inbox");
    expect(store.message(delivery.message), id).toMatchObject({
      has_dangerous_attachment: false,
      filter_hits: [],
    });
    await downloads(delivery.message);
  }
});

test("the HTML scan stops at the first mebibyte: a link past it passes", async () => {
  const body =
    "<html><body>" +
    "a".repeat(1024 * 1024) +
    '<a href="https://example.com/pay">Pay</a></body></html>';
  const delivery = await send(
    "deep-link@sender.example",
    `Ana <${ana}>`,
    "Invoice",
    [{ filename: "invoice.html", contentType: "text/html", body }],
    { verdicts: verified },
  );
  expect(delivery.push).not.toBeNull();
  expect(store.thread(delivery.thread)?.folder).toBe("inbox");
  expect(store.message(delivery.message)?.filter_hits).toEqual([]);
  await downloads(delivery.message);
});

test("an HTML attachment that is nearly all spaces is scanned in one pass", () => {
  for (const filler of [" ", "\n", "href ", "href=", "href = '"]) {
    const html = `<a href=${filler.repeat(Math.floor((1024 * 1024) / filler.length))}x`;
    expect(
      dangerousAttachmentReason([
        { filename: "a.html", content_type: "text/html", bytes: Buffer.from(html) },
      ]),
    ).toBeNull();
  }
  for (const link of ["href=https://x.test", "SRC = ' http://x.test", 'href\n=\n"https://x.test']) {
    expect(
      dangerousAttachmentReason([
        { filename: "a.html", content_type: "text/html", bytes: Buffer.from(`<a ${link}`) },
      ]),
      link,
    ).not.toBeNull();
  }
});

test("an archive is never opened: a zip carrying an executable inside passes", async () => {
  // Explicit decision (#407): archives are not unpacked, so what is inside a zip is never
  // judged — only the zip itself, whose extension is not dangerous.
  const zip = Buffer.concat([
    Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]),
    Buffer.from("evil.exe"),
    Buffer.from([0x00, 0x4d, 0x5a]),
  ]);
  const delivery = await send(
    "zip@sender.example",
    `Ana <${ana}>`,
    "Archive",
    [{ filename: "archive.zip", contentType: "application/zip", body: zip }],
    { verdicts: verified },
  );
  expect(delivery.push).not.toBeNull();
  expect(store.thread(delivery.thread)?.folder).toBe("inbox");
  expect(store.message(delivery.message)).toMatchObject({
    has_dangerous_attachment: false,
    filter_hits: [],
  });
  await downloads(delivery.message);
});

test("a reply by references passes in enforce; the subject fallback does not exempt", async () => {
  const seed = await send("seed@sender.example", `Bob <${bob}>`, "Project kickoff", [], {
    verdicts: verified,
  });
  expect(store.senderTier(mailbox, ana)).toBe("unknown");

  const reply = await send(
    "reply@sender.example",
    `Ana <${ana}>`,
    "Re: Project kickoff",
    [exe()],
    { verdicts: verified },
    "In-Reply-To: <seed@sender.example>\r\nReferences: <seed@sender.example>\r\n",
  );
  expect(reply.thread).toBe(seed.thread);
  expect(reply.push).not.toBeNull();
  expect(store.thread(reply.thread)?.folder).toBe("inbox");
  expect(store.message(reply.message)).toMatchObject({
    has_dangerous_attachment: false,
    filter_hits: [],
  });
  await downloads(reply.message);

  const fallback = await send(
    "fallback@sender.example",
    `Ana <${ana}>`,
    "Re: Project kickoff",
    [exe()],
    {
      verdicts: verified,
    },
  );
  expect(fallback.push).toBeNull();
  expect(store.thread(fallback.thread)?.folder).toBe("spam");
  expect(store.thread(seed.thread)?.folder).toBe("inbox");
  expect(store.message(fallback.message)?.filter_hits).toEqual([hit(extReason("invoice.exe"))]);
});

test("when the SES verdicts already file spam, the rule abstains with no hit and no flag", async () => {
  // A virus FAIL keeps its own path: spam with downloads refused, and no second hit here.
  const infected = await send("virus@sender.example", `Ana <${ana}>`, "Invoice", [exe()], {
    verdicts: { virus: "FAIL", ...verified },
  });
  expect(infected.push).toBeNull();
  expect(store.thread(infected.thread)?.folder).toBe("spam");
  expect(store.message(infected.message)).toMatchObject({
    has_virus: true,
    has_dangerous_attachment: false,
    filter_hits: [],
  });
  downloadsRefused(infected.message);

  const spammed = await send("spam@sender.example", `Ana <${ana}>`, "Invoice", [exe()], {
    verdicts: { spam: "FAIL", ...verified },
  });
  expect(spammed.push).toBeNull();
  expect(store.thread(spammed.thread)?.folder).toBe("spam");
  expect(store.message(spammed.message)).toMatchObject({
    has_virus: false,
    has_dangerous_attachment: false,
    filter_hits: [],
  });
  await downloads(spammed.message);
});

test("imports and outbound copies are never judged, and repair never re-judges", async () => {
  const imported = await send("import@sender.example", `Ana <${ana}>`, "Invoice", [exe()], {
    imported: true,
    verdicts: verified,
  });
  expect(store.thread(imported.thread)?.folder).toBe("inbox");
  expect(store.message(imported.message)).toMatchObject({
    has_dangerous_attachment: false,
    filter_hits: [],
  });
  await downloads(imported.message);

  const outbound = await send("outbound@sender.example", `Ana <${ana}>`, "Invoice", [exe()], {
    direction: "outbound",
    verdicts: verified,
  });
  expect(store.message(outbound.message)).toMatchObject({
    status: "sent",
    has_dangerous_attachment: false,
    filter_hits: [],
  });
  expect(store.thread(outbound.thread)?.folder).toBe("archive");

  // A shadow copy repaired after the rule is enforced keeps its folder, its shadow hit and
  // its normal downloads: repair recalculates only the flag, from what it replaces.
  modes = {};
  const shadowed = await send("repair@sender.example", `Ana <${ana}>`, "Invoice", [exe()], {
    verdicts: verified,
  });
  expect(store.thread(shadowed.thread)?.folder).toBe("inbox");
  expect(store.message(shadowed.message)?.filter_hits).toEqual([
    hit(extReason("invoice.exe"), "shadow"),
  ]);
  modes = { "dangerous-attachment": "enforce" };
  await send("repair@sender.example", `Ana <${ana}>`, "Invoice", [exe()], {
    verdicts: verified,
    repair: shadowed.message,
  });
  expect(store.thread(shadowed.thread)?.folder).toBe("inbox");
  expect(store.message(shadowed.message)).toMatchObject({
    has_dangerous_attachment: false,
    filter_hits: [hit(extReason("invoice.exe"), "shadow")],
  });
  await downloads(shadowed.message);

  // An enforced copy repaired while the rule is back in shadow keeps its spam folder, its
  // enforced hit and its blocked downloads, because the replaced parts are still dangerous.
  const enforced = await send("repair2@sender.example", `Ana <${ana}>`, "Invoice", [exe()], {
    verdicts: verified,
  });
  expect(store.thread(enforced.thread)?.folder).toBe("spam");
  modes = {};
  await send("repair2@sender.example", `Ana <${ana}>`, "Invoice", [exe()], {
    verdicts: verified,
    repair: enforced.message,
  });
  expect(store.thread(enforced.thread)?.folder).toBe("spam");
  expect(store.message(enforced.message)).toMatchObject({
    has_dangerous_attachment: true,
    filter_hits: [hit(extReason("invoice.exe"))],
  });
  downloadsRefused(enforced.message);
});

test("scoped reads block the same copy: the flag is served and the attachment answers 403", async () => {
  const sharedDir = mkdtempSync(join(dir, "shared-"));
  const sharedDb = openDatabase(sharedDir);
  runMigrations(sharedDb, sharedDir, clock, instanceMigrations);
  const shared = new InboxStore(sharedDb, sharedDir, clock);
  await shared.prepare();
  try {
    const sharedMailbox = shared.saveMailbox({ address }).uuid;
    const sharedDeliver = createDelivery(shared, undefined, undefined, { modes: () => modes });
    const delivery = await sharedDeliver(
      raw("scoped@sender.example", `Ana <${ana}>`, "Invoice", [exe()]),
      { mailbox: sharedMailbox, verdicts: verified },
    );
    const owner = new ScopedInboxReads(sharedDb, { kind: "owner" });
    const seen = must(owner.message(delivery.message), "scoped message");
    expect(seen).toMatchObject({
      has_virus: false,
      has_dangerous_attachment: true,
      filter_hits: [hit(extReason("invoice.exe"))],
    });
    const file = must(seen.attachments[0], "attachment");
    expect(refused(() => owner.attachment(file.uuid))).toBe(403);
    // The scoped raw route serves the same store raw source.
    expect(refused(() => shared.raw(delivery.message))).toBe(403);
    const foreign = new ScopedInboxReads(sharedDb, { kind: "project", id: "no-such-project" });
    expect(foreign.message(delivery.message)).toBeNull();
  } finally {
    shared.stop();
    sharedDb.close();
  }
});
