// Serial measurement for docs/perf/B191-ses-events.md: what the SES message log costs a project.
// Records `messages` messages of four events each (Send, Delivery, Open and, for 2%, a hard
// Bounce), one write transaction per event as the SNS route commits them, on a real database file
// with the production pragmas and migrations; then times the dashboard's reads over the whole range,
// the reputation window, one retention pass and the database's growth. Opt-in, not a CI threshold.
// Usage: bun test/deliverability/measure.ts [messages] [data directory]
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "@/db/connection";
import { productionMigrations, runMigrations } from "@/db/migrations";
import { writeTransaction } from "@/db/transaction";
import { parseSesEvent } from "@/deliverability/events";
import { reputationRange } from "@/deliverability/reputation";
import { createDeliverability } from "@/deliverability/service";
import { createDeliverabilityStore } from "@/deliverability/store";
import { TestClock } from "@/test/server/fixture";

const messages = Number(process.argv[2] ?? 100_000);
const directory = process.argv[3] ?? mkdtempSync(join(tmpdir(), "b191-measure-"));
const clock = new TestClock();
const db = openDatabase(directory);
runMigrations(db, directory, clock, productionMigrations);
const store = createDeliverabilityStore(db, clock);
let warnings = 0;
const service = createDeliverability({
  store,
  clock,
  settings: () => ({
    engagement: true,
    individualTracking: true,
    warnings: { bounce: 0.04, complaint: 0.0008 },
    costPer1000: 0.1,
    staleHours: 24,
    retentionDays: 90,
  }),
  classify: () => ({ kind: "tx", sendUuid: null, campaignUuid: null, subscriberUuid: null }),
  warn: () => void warnings++,
});
const domains = ["gmail.test", "outlook.test", "yahoo.test", "icloud.test", "example.test"];
/** The event's own object, as SES names it (`delivery`, `bounce`, ...). */
type Extra = Record<string, Record<string, unknown>>;
const event = (type: string, i: number, extra: Extra) =>
  JSON.stringify({
    eventType: type,
    mail: {
      timestamp: clock.now().toISOString(),
      source: "news@send.example.test",
      messageId: `ses-${i}`,
      destination: [`r${i}@${domains[i % domains.length]}`],
      headers: [{ name: "Message-ID", value: `<${crypto.randomUUID()}@example.test>` }],
      commonHeaders: { subject: `Message ${i}` },
    },
    ...extra,
  });

const timed = <T>(label: string, work: () => T) => {
  const start = performance.now();
  const result = work();
  const ms = performance.now() - start;
  console.log(`${label}: ${ms.toFixed(1)} ms`);
  return { result, ms };
};

let recorded = 0;
const ingest = timed(`record ${messages} messages`, () => {
  for (let i = 0; i < messages; i++) {
    // About 70 days of sending, oldest first.
    clock.advance(60_000);
    const at = clock.now().toISOString();
    const types: Array<[string, Extra]> = [
      ["Send", { send: {} }],
      ["Delivery", { delivery: { timestamp: at, smtpResponse: "250 OK" } }],
      ["Open", { open: { timestamp: at, userAgent: "Mozilla/5.0" } }],
    ];
    if (i % 50 === 0) {
      types.push([
        "Bounce",
        {
          bounce: {
            bounceType: "Permanent",
            bouncedRecipients: [{ emailAddress: `r${i}@x.test`, status: "5.1.1" }],
          },
        },
      ]);
    }
    for (const [type, extra] of types) {
      const parsed = parseSesEvent(event(type, i, extra), clock.now());
      if (parsed) {
        writeTransaction(db, () => service.receive(parsed));
        recorded++;
      }
    }
  }
});
console.log(`events: ${recorded}, ${((ingest.ms * 1000) / recorded).toFixed(1)} µs/event`);
db.run("PRAGMA wal_checkpoint(TRUNCATE)");
const size = statSync(join(directory, "iglo-email.db")).size;
console.log(
  `database: ${(size / 1024 / 1024).toFixed(1)} MiB, ${(size / messages).toFixed(0)} B/message`,
);

const all = { from: "2000-01-01T00:00:00.000Z", to: "2100-01-01T00:00:00.000Z" };
const filter = { ...all, kind: "", status: "", query: "" };
timed("totals, whole range", () => store.totals(all));
timed("daily series, whole range", () => store.series(all, "day"));
timed("recipient domains, whole range", () => store.domains(all, "recipient", 50));
timed("messages page 1 (with total)", () => store.messages(filter, 20, 0));
timed("messages search 'r99'", () => store.messages({ ...filter, query: "r99" }, 20, 0));
timed("problem recipients", () => store.problems(all, 100));
timed("reputation window (7 days)", () => store.window(reputationRange(clock.now())));
timed("recipient history", () => store.recipient("r12345@gmail.test", 100));
timed("export (all rows)", () => [...store.exportMessages(filter, 10_000_000)].length);
timed("retention pass (100 messages)", () =>
  writeTransaction(db, () => store.purge(new Date(clock.now().getTime()), 100)),
);
console.log(`warnings queued: ${warnings}`);
store.close();
db.close();
if (!process.argv[3]) {
  rmSync(directory, { recursive: true, force: true });
}
