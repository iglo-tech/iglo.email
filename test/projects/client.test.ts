// The tests' own clients never send on a connection they used before. The server closes one that has
// been idle for 10 s, and if a handler holds the server up at that moment, a request that arrives
// meanwhile is lost with it: fetch repeats a GET, and fails a POST with ECONNRESET. Here that happens
// to every connection used twice.
import { createServer, connect } from "node:net";
import type { AddressInfo } from "node:net";
import { expect, setDefaultTimeout, test } from "bun:test";
import { logIn, request, sessionHeaders } from "@/test/projects/fixture";
import { openLifecycle, PRIMARY } from "@/test/projects/lifecycle-fixture";
import { asBody } from "@/test/read-body";
import { TestClock } from "@/test/server/fixture";
import { instanceClient } from "@/test/settings/instance-client";
import { watchEachTest } from "@/test/watch-test";

setDefaultTimeout(60_000);
const watch = watchEachTest();

/** A port in front of `target` that resets a connection once a second request comes on it. */
async function resetsReused(target: number) {
  let resets = 0;
  const server = createServer((client) => {
    const upstream = connect(target, PRIMARY);
    let hasAnswered = false;
    client.on("error", () => upstream.destroy()).on("close", () => upstream.destroy());
    upstream.on("error", () => client.destroy()).on("close", () => client.end());
    upstream.on("data", (chunk) => {
      hasAnswered = true;
      client.write(chunk);
    });
    client.on("data", (chunk) => {
      if (hasAnswered) {
        resets++;
        client.resetAndDestroy();
      } else {
        upstream.write(chunk);
      }
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, PRIMARY, resolve);
  });
  watch.cleanup("the proxy", () => server.close());
  const { port } = asBody<AddressInfo>(server.address());
  return { port, resets: () => resets };
}

test("a request of the shared clients does not depend on a connection used before", async () => {
  const f = await watch.named("the start", () =>
    openLifecycle(new TestClock(), { cleanup: watch.cleanup }),
  );
  const proxy = await resetsReused(f.port);
  const session = await watch.named("the login", () => logIn(proxy.port, PRIMARY, f.admin));
  for (const name of ["one", "two"]) {
    const response = await watch.named(`the list ${name}`, () =>
      request(proxy.port, PRIMARY, "/api/lists", {
        method: "POST",
        headers: sessionHeaders(session),
        body: JSON.stringify({ name, type: "public", optin: "single" }),
      }),
    );
    expect(response.status).toBe(200);
    await response.text();
  }
  const client = await watch.named("the instance login", () =>
    instanceClient(`http://${PRIMARY}:${proxy.port}`, f.admin),
  );
  await watch.named("a setting", () => client.put("messaging.max_send_rate", 0));
  await watch.named("another", () => client.put("messaging.max_send_rate", 10));
  expect(proxy.resets()).toBe(0);
});
