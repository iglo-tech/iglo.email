import { afterEach, beforeEach, expect, test } from "bun:test";
import { fixture, minute, team } from "@/test/intake/fixture";
import { readJson } from "@/test/read-body";

// The envelope MAIL FROM (`mail.source`) is intake evidence: stored from a signed
// notice, absent for a sweep, replaced when a signed notice supersedes a sweep,
// and cleared with the verdicts once a row is done or dismissed. Matching blocks
// against it is #399, not this file.

// What hangs or spins is ended by the fixture's watch.

let f: Awaited<ReturnType<typeof fixture>>;

interface IntakeRow {
  id: bigint;
  state: string;
  source: string;
  envelope_from: string;
  verdicts_json: string;
  discarded: bigint;
  updated_at: string;
}

function intakeRow(): IntakeRow | null {
  const db = f.instanceDb();
  try {
    return (
      db
        .query<IntakeRow, []>(
          "SELECT id,state,source,envelope_from,verdicts_json,discarded,updated_at " +
            "FROM inbox_intake WHERE ses_id='notice'",
        )
        .get() ?? null
    );
  } finally {
    db.close();
  }
}

async function keptCount() {
  return (await readJson<{ data: Array<unknown> }>(await f.call("GET", "/api/instance/inbox/kept")))
    .data.length;
}

beforeEach(async () => {
  f = await fixture(false);
  await f.set("s3_keep_days", 30);
});
afterEach(() => f?.close());

test("a signed notice stores the normalized envelope MAIL FROM", async () => {
  f.s3.put("notice");
  await f.set("enabled", true);
  expect(await f.notify("notice", [team], { source: "Envelope@Example.NET" })).toBe(200);
  await f.wait(() => intakeRow()?.envelope_from === "envelope@example.net");
  await f.wait(async () => (await keptCount()) === 1);
  expect(intakeRow()).toMatchObject({ source: "sns", state: "kept" });
});

test("a sweep row has no envelope MAIL FROM", async () => {
  f.s3.put("notice", undefined, 80);
  await f.set("enabled", true);
  await f.wait(async () => (await keptCount()) === 1);
  expect(intakeRow()).toMatchObject({ source: "sweep", envelope_from: "" });
});

test("a signed notice replaces the sweep evidence without extending retention", async () => {
  f.s3.put("notice", undefined, 80);
  await f.set("enabled", true);
  await f.wait(async () => (await keptCount()) === 1);
  const swept = intakeRow();
  expect(swept).toMatchObject({ source: "sweep", envelope_from: "" });
  expect(await f.notify("notice", [team], { source: "bounce@example.net" })).toBe(200);
  await f.wait(() => intakeRow()?.envelope_from === "bounce@example.net");
  const signed = intakeRow();
  expect(signed).toMatchObject({ source: "sns", state: "kept" });
  expect(signed?.updated_at).toBe(swept?.updated_at);
});

test("done clears the envelope MAIL FROM with the verdicts", async () => {
  f.s3.put("notice");
  await f.set("enabled", true);
  expect(await f.notify("notice", [team], { source: "sender@example.net" })).toBe(200);
  await f.wait(async () => (await keptCount()) === 1);
  expect(intakeRow()?.envelope_from).toBe("sender@example.net");
  await f.set("s3_keep_days", 0);
  f.clock.advance(minute);
  await f.wait(() => intakeRow()?.state === "done");
  expect(intakeRow()).toMatchObject({
    state: "done",
    envelope_from: "",
    verdicts_json: "{}",
  });
});

test("dismissing a waiting row clears the envelope MAIL FROM with the verdicts", async () => {
  f.s3.errors.set("GET inbound/notice", "AccessDenied");
  f.s3.put("notice");
  await f.set("enabled", true);
  expect(await f.notify("notice", [team], { source: "sender@example.net" })).toBe(200);
  await f.wait(() => intakeRow()?.envelope_from === "sender@example.net");
  await f.wait(async () =>
    (await (await f.call("GET", "/api/instance/inbox/waiting")).text()).includes("Retrying"),
  );
  await f.settled();
  const row = intakeRow();
  expect(row).not.toBeNull();
  const dismissed = await f.call("DELETE", `/api/instance/inbox/waiting/${row!.id}`);
  expect(dismissed.status).toBe(204);
  expect(intakeRow()).toMatchObject({
    state: "done",
    discarded: 1n,
    envelope_from: "",
    verdicts_json: "{}",
  });
});
