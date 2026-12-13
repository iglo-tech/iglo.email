// B186 (D206): what address validation costs. Run with `bun test/perf/validation/measure.ts`; the
// report is docs/perf/B186-validation.md. No network: the lists come from an injected fetch and the
// measured paths never resolve DNS (the send path never does).
//
// 1. A disposable-list refresh writing 200,000 domains into a file-backed instance.db, then the same
//    body again (unchanged, skipped by its hash).
// 2. The send path's per-address cost: `check()` with validation off, and on with the 200,000
//    domains, ten rules and a history lookup, against a loop with no check at all.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRealClock } from "@/clock";
import { openInstanceDatabase } from "@/projects/instance";
import { createInstanceSettings } from "@/settings/instance";
import { createDisposableLists } from "@/validation/disposable";
import { createAddressValidation } from "@/validation/validator";
import { asBody } from "@/test/read-body";

const DOMAINS = 200_000;
const ADDRESSES = 200_000;
const RUNS = 5;

const directory = mkdtempSync(join(tmpdir(), "b186-measure-"));
const median = (values: Array<number>) => values.toSorted((a, b) => a - b)[values.length >> 1]!;
const listUrl = "https://lists.example.test/disposable.txt";
const body = Array.from({ length: DOMAINS }, (_, index) => `burner-${index}.example.test`).join(
  "\n",
);
const listFetch = asBody<typeof fetch>(async () => new Response(body));

try {
  const clock = createRealClock();
  const db = openInstanceDatabase(join(directory, "data"), clock);
  const settings = createInstanceSettings(db, clock);

  // 1. Refresh.
  const fresh: Array<number> = [];
  const unchanged: Array<number> = [];
  for (let run = 0; run < RUNS; run += 1) {
    db.run("DELETE FROM disposable_domains");
    db.run("DELETE FROM disposable_sources");
    const lists = createDisposableLists({
      db,
      clock,
      settings: () => ({ enabled: true, lists: [listUrl] }),
      attention: (line) => console.error(line),
      fetch: listFetch,
    });
    let started = performance.now();
    await lists.refresh(new AbortController().signal, true);
    fresh.push(performance.now() - started);
    started = performance.now();
    await lists.refresh(new AbortController().signal, true);
    unchanged.push(performance.now() - started);
  }

  // 2. Per-address cost on the send path.
  const validation = createAddressValidation({
    db,
    clock,
    settings: settings.reader,
    attention: (line) => console.error(line),
    history: () => ({ hardBounced: false, complained: false }),
    fetch: listFetch,
  });
  for (let index = 0; index < 10; index += 1) {
    validation.rules.put({
      value: `blocked-${index}.example.test`,
      action: "block",
      note: "",
    });
  }
  const addresses = Array.from(
    { length: ADDRESSES },
    (_, index) => `person-${index}@${index % 2 ? "company" : `burner-${index}`}.example.test`,
  );
  const pass = (check: (email: string) => boolean) => {
    const started = performance.now();
    let accepted = 0;
    for (const address of addresses) {
      accepted += check(address) ? 1 : 0;
    }
    return { ms: performance.now() - started, accepted };
  };
  const timed = (check: (email: string) => boolean) => {
    const runs = Array.from({ length: RUNS }, () => pass(check));
    return {
      ms: median(runs.map((run) => run.ms)),
      accepted: runs[0]!.accepted,
    };
  };
  const none = timed(() => true);
  settings.update((current) => ({ ...current, "validation.enabled": false }));
  const off = timed((email) => validation.check(email, null).valid);
  settings.update((current) => ({
    ...current,
    "validation.enabled": true,
    "validation.disposable_lists": [listUrl],
  }));
  const on = timed((email) => validation.check(email, null).valid);

  const perAddress = (ms: number) => `${((ms * 1000) / ADDRESSES).toFixed(2)} µs`;
  console.log(
    `Bun ${Bun.version}, ${DOMAINS} list domains, ${ADDRESSES} addresses, median of ${RUNS}`,
  );
  console.log(`refresh, new body:       ${median(fresh).toFixed(0)} ms`);
  console.log(`refresh, unchanged body: ${median(unchanged).toFixed(0)} ms`);
  console.log(`no check:                ${none.ms.toFixed(0)} ms (${perAddress(none.ms)} each)`);
  console.log(
    `check, validation off:   ${off.ms.toFixed(0)} ms (${perAddress(off.ms)} each), ${off.accepted} accepted`,
  );
  console.log(
    `check, validation on:    ${on.ms.toFixed(0)} ms (${perAddress(on.ms)} each), ${on.accepted} accepted`,
  );
  settings.close();
  db.close();
} finally {
  rmSync(directory, { recursive: true, force: true });
}
