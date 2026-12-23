// The inbox app on the real server, for its browser tests (test/e2e/specs/inbox-real.e2e.js): the
// instance of test/inbox/wired.ts, whose mail goes to a sink in this process.
//
//   bun test/inbox/real-server.ts     prints its origin and the address of its controls
//
// POST <controls>/<action> does what comes from outside the app: see `controls`.
import { must } from "@/invariant";
import { mail } from "@/test/inbox/mail";
import { wired } from "@/test/inbox/wired";
import type { Slug } from "@/test/inbox/wired";
import { asBody } from "@/test/read-body";

const f = await wired({ forBrowser: true });
const mailboxes: Record<Slug, string> = {
  main: (await f.mailbox("main", "team@example.com")).uuid,
  other: (await f.mailbox("other", "hello@example.org")).uuid,
};

const controls: Record<string, (input: never) => unknown> = {
  /** What a browser needs to be the operator without the sign-in form. */
  session: () => f.operator.cookie,
  admin: () => f.admin,
  deliver: ({ slug, raw, ...fields }: { slug: Slug; raw?: string } & Parameters<typeof mail>[0]) =>
    f.deliver(slug, mailboxes[slug], raw ?? mail(fields)),
  /** What reached the mail server, oldest first. */
  sent: () => f.sink.messages,
  /** The mail server refuses this recipient; without one it takes all. */
  refuse: ({ to }: { to?: string }) => {
    f.endpoint.reject = (address) => address === to && "550 no such user";
  },
  settings: (values: Record<string, unknown>) => f.settings(values),
};

const control = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const action = must(controls[new URL(request.url).pathname.slice(1)], request.url);
    return Response.json({ data: (await action(asBody<never>(await request.json()))) ?? null });
  },
});
process.once("SIGTERM", () => {
  void Promise.all([control.stop(true), f.close()]).then(() => process.exit(0));
});
console.log(`http://127.0.0.1:${f.port} http://127.0.0.1:${control.port}`);
