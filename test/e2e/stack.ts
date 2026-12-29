// What the adapted specs and the agent-browser check run against: dist/iglo.email on a generated
// data directory, the loopback SMTP sink, and a second instance that never gets an administrator. Both use a registered legacy primary.
import { resolve } from "node:path";
import { childrenOf } from "@/test/progress";
import { withProduction } from "@/test/contract/owned";
import { apiClient, startMailbox, startProduction } from "@/test/worked-example/harness";
import type { Mailbox } from "@/test/worked-example/harness";

export const root = resolve(import.meta.dir, "../..");

export interface Stack {
  origin: string;
  dataDir: string;
  blankOrigin: string;
  mailbox: Mailbox;
  /** Its two servers, whose work a spec waits for. */
  pids: ReadonlyArray<number>;
  /** The server's recent stderr, which carries what needs attention (for a diagnosis). */
  errors: () => string;
}

export async function withStack(run: (stack: Stack) => Promise<number>): Promise<number> {
  const others = new Set(childrenOf(process.pid));
  const production = await startProduction();
  const mailbox = await startMailbox();
  try {
    const api = await apiClient(production.origin);
    const settings = await api.ok<Record<string, any>>("/api/settings");
    await api.ok("/api/settings/smtp", "PUT", [
      {
        ...settings.smtp[0],
        enabled: true,
        host: "127.0.0.1",
        port: mailbox.port,
        auth_protocol: "none",
        username: "",
        password: "",
        tls_type: "none",
        email_headers: [],
      },
    ]);
    // Each test is its own client through this setting; see test/e2e/helpers.js.
    const current = await api.ok<Record<string, any>>("/api/settings");
    await api.ok("/api/settings", "PUT", {
      ...current,
      "security.trusted_proxies": ["127.0.0.1"],
    });
    return await withProduction(
      resolve(root, "dist/iglo.email"),
      new AbortController().signal,
      (blankOrigin) =>
        run({
          origin: production.origin,
          dataDir: production.dataDir,
          blankOrigin,
          mailbox,
          pids: childrenOf(process.pid).filter((pid) => !others.has(pid)),
          errors: production.errors,
        }),
      undefined,
      // However long it takes: test/e2e/run.ts ends a run that stands still.
      Infinity,
    );
  } finally {
    await mailbox.close();
    await production.stop();
    await production.close();
  }
}

/**
 * `count` independent stacks, each with its own server, data directory, SMTP sink and administrator-less
 * instance. Specs change settings that every user of a server shares (SMTP, captcha, tracking,
 * trusted URLs), so parallel runs never share a server; they share nothing but the executable.
 */
export async function withStacks(
  count: number,
  run: (stacks: Array<Stack>) => Promise<number>,
  started: Array<Stack> = [],
): Promise<number> {
  if (started.length === count) {
    return run(started);
  }
  return withStack((stack) => withStacks(count, run, [...started, stack]));
}
