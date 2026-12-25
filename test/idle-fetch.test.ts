import { expect, test } from "bun:test";
import { idleFetch } from "@/test/idle-fetch";
import { untilState } from "@/test/wait";
import { endsWithParent } from "@/test/ends-with-parent";
import { firstOutput, stopChild } from "@/test/serve-port";

// Mutation: no CPU limit of its own, and the answer is given after 3 s.
test("a request whose answer computes for too long fails by its path", async () => {
  const child = Bun.spawn(
    endsWithParent(
      process.execPath,
      "-e",
      `const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
        const from = process.cpuUsage().user;
        while (process.cpuUsage().user - from < 3_000_000) {}
        return new Response("late");
      } });
      console.log("http://127.0.0.1:" + server.port);`,
    ),
    { stdout: "pipe", stderr: "pipe" },
  );
  try {
    const origin = await firstOutput(child);
    const failure = await idleFetch(1000)(`${origin}/slow`).then(() => "answered", String);
    expect(failure).toStartWith("Error: The answer to /slow: spins, no progress in");
  } finally {
    await stopChild(child, "SIGKILL");
  }
});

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
