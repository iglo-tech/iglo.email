// B104: the campaigns fixture served over a real socket, as a child process. The concurrency test
// in markdown-time.test.ts sends its requests from the test process, so a render that blocks this
// process delays the answer to a read. The delay is measured here, from the arrival of the first
// preview until a read is answered (`READ_MS`), so a client that gets no CPU cannot hide a block.
// Prints one JSON line with the origin, a campaign id and the reader's session headers, then serves
// until it is killed.
import { campaignsFixture } from "@/test/campaigns/fixture";
import { READ_MS, readerSession } from "@/test/campaigns/markdown-support";
import { stopwatch } from "@/test/cpu-time";

const f = await campaignsFixture();
const news = await f.list("news");
const campaign = await f.campaign({ name: "md", subject: "s", lists: [news] });
const headers = await readerSession(
  f,
  "md-reader",
  ["campaigns:get"],
  [{ id: news, permissions: ["list:get"] }],
);
let sinceFirstPreview: (() => number) | undefined;
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const url = new URL(request.url);
    const hasBody = request.method !== "GET" && request.method !== "HEAD";
    if (hasBody) {
      sinceFirstPreview ??= stopwatch();
    }
    const response = await f.request(`${url.pathname}${url.search}`, {
      method: request.method,
      headers: request.headers,
      ...(hasBody ? { body: await request.arrayBuffer() } : {}),
    });
    if (!hasBody && sinceFirstPreview) {
      response.headers.set(READ_MS, String(sinceFirstPreview()));
    }
    return response;
  },
});
console.log(
  JSON.stringify({ origin: `http://127.0.0.1:${server.port}`, campaign: campaign.id, headers }),
);
process.on("SIGTERM", () => {
  // The signal handler cannot await: the stop and the fixture close run to completion, then the process exits.
  void server.stop(true);
  void f.close().then(() => process.exit(0));
});
