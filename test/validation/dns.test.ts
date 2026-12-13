// B186 (D206): the DNS check's bounds against a nameserver that never answers. A caller waits at
// most the deadline, on the injected clock, and a full queue answers at once; both are `transient`,
// which counts as a pass. The DNS server is a loopback fixture.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { TestClock } from "@/test/server/fixture";
import { startDnsServer } from "@/test/validation/dns-server";
import type { Zone } from "@/test/validation/dns-server";
import { createMailDomainCheck } from "@/validation/dns";

const SILENT = 81;
const zones = new Map<string, Zone>([
  ["good.test", { mx: ["mx.good.test"] }],
  ...Array.from(
    { length: SILENT },
    (_, index) => [`s${index}.slow.test`, { silent: true }] as const,
  ),
]);
let dns: Awaited<ReturnType<typeof startDnsServer>>;

beforeAll(async () => {
  dns = await startDnsServer(zones);
});
afterAll(() => {
  dns.close();
});

test("a silent zone answers transient at the deadline, and a full queue answers at once", async () => {
  const clock = new TestClock();
  const check = createMailDomainCheck({ clock, servers: () => [dns.address] });
  // 16 lookups in flight and 64 waiting: the next one does not queue behind them.
  const held = Array.from({ length: SILENT - 1 }, (_, index) => check.check(`s${index}.slow.test`));
  expect(await check.check(`s${SILENT - 1}.slow.test`)).toBe("transient");
  // Every held caller gets its answer at the deadline, not after the resolver's retries.
  clock.advance(10_000);
  expect(new Set(await Promise.all(held))).toEqual(new Set(["transient"]));
  // The expired callers left the queue: a new check waits for a slot instead of answering at once.
  let settled = false;
  const later = check.check("good.test").then((result) => {
    settled = true;
    return result;
  });
  await Bun.sleep(20);
  expect(settled).toBe(false);
  clock.advance(10_000);
  expect(await later).toBe("transient");
});
