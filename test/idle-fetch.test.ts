import { expect, test } from "bun:test";
import { idleFetch } from "@/test/idle-fetch";

test("a request whose answer waits too long fails by its path, without its query", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) =>
      request.url.includes("/held") ? new Promise<Response>(() => {}) : new Response("ok"),
  });
  const origin = `http://127.0.0.1:${server.port}`;
  try {
    expect(await (await idleFetch(500)(`${origin}/health`)).text()).toBe("ok");
    const failure = await idleFetch(500)(`${origin}/held?to=one@example.com`).then(String, String);
    expect(failure).toMatch(/^Error: The answer to \/held: hangs, no progress in/);
  } finally {
    await server.stop(true);
  }
});
