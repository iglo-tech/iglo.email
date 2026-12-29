import { expect, test } from "bun:test";
import { join } from "node:path";

test("project IMAP uses the revision from the authorized lookup and distinguishes stale access from a running job", async () => {
  const mailbox = crypto.randomUUID();
  const address = "local@example.test";
  const revision = "scope/v+1";
  const paths: Array<string> = [];
  let problem = "Reload the Inbox";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      paths.push(url.pathname + url.search);
      if (request.method === "GET") {
        return Response.json(
          { data: url.pathname.endsWith("/mailboxes") ? [{ uuid: mailbox, address }] : [] },
          { headers: { "X-Inbox-Revision": revision } },
        );
      }
      await request.text();
      return Response.json(
        { message: problem },
        { status: problem === "Import scope unavailable" ? 403 : 409 },
      );
    },
  });
  try {
    const run = async (target: string) => {
      const child = Bun.spawn(
        [
          process.execPath,
          join(process.cwd(), "src/main.ts"),
          "inbox",
          "import-imap",
          "--url",
          server.url.href,
          "--mailbox",
          target,
          "--host",
          "imap.example.test",
          "--user",
          "fixture",
        ],
        {
          env: { IGLO_API_TOKEN: "fixture:example", IMAP_PASSWORD: "test-only" },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const output = await new Response(child.stderr).text();
      expect(await child.exited, output).toBe(1);
      expect(output).not.toContain("test-only");
      return output;
    };
    expect(await run(mailbox)).toContain("Inbox access changed");
    problem = "Import scope unavailable";
    expect(await run(address)).toContain("cannot verify");
    const start = "/api/inbox/import/imap?revision=" + encodeURIComponent(revision);
    expect(paths).toEqual(["/api/inbox/import/jobs", start, "/api/inbox/mailboxes", start]);
  } finally {
    await server.stop(true);
  }
});
