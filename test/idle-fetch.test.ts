import { expect, test } from "bun:test";
import { idleFetch } from "@/test/idle-fetch";
import { untilState } from "@/test/wait";

// Mutation: the wait ends at the headers, and /partial is given to the caller.
test("a request whose headers or body never come fails by its path, without its query, and is aborted", async () => {
  const aborted: Array<string> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/health") {
        return new Response("ok");
      }
      request.signal.addEventListener("abort", () => aborted.push(pathname));
      return pathname === "/held"
        ? new Promise<Response>(() => {})
        : new Response(
            new ReadableStream({
              start: (controller) => controller.enqueue(new TextEncoder().encode('{"data":')),
            }),
          );
    },
  });
  const origin = `http://127.0.0.1:${server.port}`;
  try {
    expect(await (await idleFetch(500)(`${origin}/health`)).text()).toBe("ok");
    for (const path of ["/held", "/partial"]) {
      const failure = await idleFetch(500)(`${origin}${path}?to=one@example.com`).then(
        () => "answered",
        String,
      );
      expect(failure).toStartWith(`Error: The answer to ${path}: hangs, no progress in`);
    }
    await untilState(() => aborted.length === 2, { label: "both requests are aborted" });
    expect(aborted).toEqual(["/held", "/partial"]);
  } finally {
    await server.stop(true);
  }
});
