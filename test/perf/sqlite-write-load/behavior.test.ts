// Specification for the synthetic-only HTTP fixture, not a production endpoint.
import { expect, test } from "bun:test";
import { statfsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { startSpikeFixture } from "@/test/perf/sqlite-write-load/fixture";
import { readJson } from "@/test/read-body";
import { TEST_TIMEOUT_MS } from "@/../scripts/test";

async function request(origin: string, input: unknown) {
  const response = await fetch(`${origin}/synthetic/write-load`, {
    method: "POST",
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
  });
  return {
    status: response.status,
    ...(await readJson<{ result?: any; error?: string }>(response)),
  };
}

async function withFixture(fn: (origin: string, reopen: () => Promise<string>) => Promise<void>) {
  const base = resolve(
    process.env.IGLO_EMAIL_PERF_DIR ?? join(import.meta.dir, "../../../upstream/measurements"),
  );
  await mkdir(base, { recursive: true });
  const disk = await realpath(base);
  if ([0x01_02_19_94, 0x85_84_58_f6].includes(Number(statfsSync(disk).type))) {
    throw new Error("Synthetic subscriber/event fixtures require disk-backed storage");
  }
  const directory = await mkdtemp(join(disk, "iglo-spike-contract-"));
  let fixture = startSpikeFixture(directory);
  try {
    await fn(fixture.origin, async () => {
      await fixture.close();
      fixture = startSpikeFixture(directory);
      return fixture.origin;
    });
  } finally {
    await fixture.close();
    await rm(directory, { recursive: true, force: true });
  }
}

test("reservation is durable before processing, bounded, ordered and never replayed on reopen", async () => {
  await withFixture(async (origin, reopen) => {
    expect((await request(origin, { action: "setup", subscribers: 5 })).status).toBe(200);
    expect((await request(origin, { action: "status" })).result).toMatchObject({
      journal: "wal",
      foreignKeys: "1",
      synchronous: "2",
      timeout: "5000",
      safeInteger: "9223372036854775807",
      cursor: 0,
      sent: 0,
      events: 0,
      integrity: "ok",
      foreignKeyErrors: 0,
    });
    expect((await request(origin, { action: "reserve", count: 3 })).result).toEqual([1, 2, 3]);
    expect((await request(origin, { action: "status" })).result).toMatchObject({
      cursor: 3,
      sent: 0,
    });
    expect((await request(origin, { action: "process", count: 1 })).result).toEqual({
      sent: 1,
      inTransaction: false,
    });
    const restarted = await reopen();
    expect((await request(restarted, { action: "status" })).result).toMatchObject({
      cursor: 3,
      sent: 1,
    });
    expect((await request(restarted, { action: "reserve", count: 3 })).result).toEqual([4, 5]);
    expect((await request(restarted, { action: "status" })).result).toMatchObject({
      cursor: 5,
      sent: 1,
    });
  });
});

test("event batches are atomic, unique per subscriber and remain after reopening", async () => {
  await withFixture(async (origin, reopen) => {
    await request(origin, { action: "setup", subscribers: 5 });
    const one = { subscriber: 1, key: "same", sequence: 1 };
    expect((await request(origin, { action: "events", events: [one, one] })).status).toBe(400);
    expect((await request(origin, { action: "status" })).result.events).toBe(0);
    expect(
      (
        await request(origin, {
          action: "events",
          events: [one, { subscriber: 2, key: "same", sequence: 2 }],
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await request(origin, {
          action: "events",
          events: [{ subscriber: 9, key: "missing", sequence: 3 }],
        })
      ).status,
    ).toBe(400);
    const restarted = await reopen();
    expect((await request(restarted, { action: "status" })).result).toMatchObject({
      events: 2,
      distinctEvents: 2,
      integrity: "ok",
      foreignKeyErrors: 0,
    });
  });
});

test("FTS follows insert, update and delete, including transaction rollback", async () => {
  await withFixture(async (origin, reopen) => {
    await request(origin, { action: "setup", subscribers: 5 });
    await request(origin, {
      action: "subscriber",
      operation: "insert",
      id: 20,
      name: "Zebra original",
      email: "original@example.test",
    });
    expect((await request(origin, { action: "search", term: "zebra" })).result).toEqual([20]);
    await request(origin, {
      action: "subscriber",
      operation: "update",
      id: 20,
      name: "Otter changed",
      email: "changed@example.test",
    });
    expect((await request(origin, { action: "search", term: "zebra" })).result).toEqual([]);
    expect((await request(origin, { action: "search", term: "changed" })).result).toEqual([20]);
    expect(
      (await request(origin, { action: "subscriber", operation: "delete", id: 20, rollback: true }))
        .status,
    ).toBe(200);
    expect((await request(origin, { action: "search", term: "otter" })).result).toEqual([20]);
    await request(origin, {
      action: "subscriber",
      operation: "update",
      id: 20,
      name: "Badger rollback",
      email: "rollback@example.test",
      rollback: true,
    });
    expect((await request(origin, { action: "search", term: "badger" })).result).toEqual([]);
    await request(origin, { action: "subscriber", operation: "delete", id: 20 });
    await request(origin, {
      action: "subscriber",
      operation: "insert",
      id: 21,
      name: "Marten rollback",
      email: "marten@example.test",
      rollback: true,
    });
    const restarted = await reopen();
    expect((await request(restarted, { action: "search", term: "otter" })).result).toEqual([]);
    expect((await request(restarted, { action: "search", term: "marten" })).result).toEqual([]);
    expect((await request(restarted, { action: "status" })).result).toMatchObject({
      integrity: "ok",
      foreignKeyErrors: 0,
    });
  });
});

test("independent fixed deadlines use the injected clock and exclude catch-up from the window", async () => {
  await withFixture(async (origin) => {
    await request(origin, { action: "setup", subscribers: 200 });
    await request(origin, { action: "start", durationMs: 1000, mode: "batch" });
    await request(origin, { action: "advance", ms: 200 });
    const first = (await request(origin, { action: "workload" })).result;
    expect(first.offeredCampaign).toBe(11);
    expect(first.offeredEvents).toBe(21);
    expect(first.completedCampaign).toBe(11);
    expect(first.committedEvents).toBe(21);
    await request(origin, { action: "advance", ms: 800 });
    const window = (await request(origin, { action: "workload" })).result;
    expect(window.offeredCampaign).toBe(50);
    expect(window.offeredEvents).toBe(100);
    expect(window.completedCampaign).toBe(11);
    expect(window.committedEvents).toBe(21);
    expect(window.campaignBacklog).toBe(39);
    expect(window.eventBacklog).toBe(79);
    await request(origin, { action: "drain" });
    const drained = (await request(origin, { action: "workload" })).result;
    expect(drained.completedCampaign).toBe(11);
    expect(drained.committedEvents).toBe(21);
    expect(drained.drainedCampaign).toBe(39);
    expect(drained.drainedEvents).toBe(79);
    expect((await request(origin, { action: "status" })).result).toMatchObject({
      cursor: 50,
      sent: 50,
      events: 100,
      distinctEvents: 100,
    });
  });
});

test("batched and per-record modes commit the same offered work with fewer transactions", async () => {
  const observations: Record<string, any> = {};
  for (const mode of ["record", "batch", "campaign-only"]) {
    await withFixture(async (origin) => {
      await request(origin, { action: "setup", subscribers: 200 });
      await request(origin, { action: "start", durationMs: 1000, mode });
      await request(origin, { action: "advance", ms: 200 });
      observations[mode] = {
        workload: (await request(origin, { action: "workload" })).result,
        status: (await request(origin, { action: "status" })).result,
      };
    });
  }
  for (const mode of ["record", "batch"]) {
    expect(observations[mode].status).toMatchObject({
      cursor: 11,
      sent: 11,
      events: 21,
      distinctEvents: 21,
    });
    expect(observations[mode].workload.completedChurn).toBe(2);
  }
  for (const kind of ["reservation", "progress", "events", "subscriber"]) {
    expect(observations.batch.workload.transactions[kind].records).toBe(
      observations.record.workload.transactions[kind].records,
    );
    expect(observations.batch.workload.transactions[kind].count).toBeLessThan(
      observations.record.workload.transactions[kind].count,
    );
  }
  expect(observations["campaign-only"].status).toMatchObject({ cursor: 11, sent: 11, events: 0 });
  expect(observations["campaign-only"].workload.offeredChurn).toBe(0);
});
