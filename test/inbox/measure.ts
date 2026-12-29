// Opt-in measurement of a compiled executable (docs/perf/B192-inbox.md):
//   bun test/inbox/measure.ts <executable> render [repeats] [ordinary]
//   bun test/inbox/measure.ts <executable> send [MiB,MiB] [dkim|plain] [sends at once]
//   bun test/inbox/measure.ts <executable> drafts [saves at once] [chunked]
// `drafts` saves drafts of 3.9 MB at the same moment and reads the peak memory. `render` opens an ordinary message and each hostile shape while another client asks for a small
// answer every 5 ms; `send` sends messages with 25 MiB of random files each to a slow
// server and reads the peak memory.
import { registerLegacyPrimary } from "@/test/projects/legacy";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRealClock } from "@/clock";
import { openDatabase } from "@/db/connection";
import { createDelivery } from "@/inbox/deliver";
import { InboxStore } from "@/inbox/store";
import type { Draft, Mailbox, Message } from "@/inbox/types";
import { must } from "@/invariant";
import { projectDirectory } from "@/projects/layout";
import { hostileShapes } from "@/test/inbox/hostile-shapes";
import { mail } from "@/test/inbox/mail";
import { asBody } from "@/test/read-body";
import { instanceClient } from "@/test/settings/instance-client";
import { startSink } from "@/test/tx/sink";

const [executable = "dist/iglo.email", mode = "render"] = process.argv.slice(2);
const dataDir = mkdtempSync(join(tmpdir(), "inbox-measure-"));
registerLegacyPrimary(dataDir);
const admin = { user: "measure-admin", password: "measure-password" };
async function start() {
  const child = Bun.spawn(
    [
      executable,
      "serve",
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--root-url",
      "http://127.0.0.1",
      "--data-dir",
      dataDir,
    ],
    {
      env: {
        PATH: "",
        IGLO_EMAIL_ADMIN_USER: admin.user,
        IGLO_EMAIL_ADMIN_PASSWORD: admin.password,
      },
      stdout: "pipe",
      stderr: "inherit",
    },
  );
  const line = await child.stdout.values().next();
  const port = Number(/port (\d+)/.exec(Buffer.from(must(line.value, "port")).toString())?.[1]);
  const origin = `http://127.0.0.1:${port}`;
  const client = await instanceClient(origin, admin);
  const inbox = "/api/instance/inbox/projects/main";
  return {
    child,
    origin,
    client,
    inbox,
    async call<T>(method: string, path: string, body?: unknown) {
      const response = await client.call(inbox + path, method, body);
      const text = await response.text();
      if (!response.ok) {
        throw new Error(`${method} ${path}: ${response.status} ${text}`);
      }
      return asBody<{ data: T }>(JSON.parse(text)).data;
    },
    async stop() {
      child.kill();
      await child.exited;
    },
  };
}
const peak = (pid: number) =>
  Number(/^VmHWM:\s*(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, "utf-8"))?.[1]) / 1024;
const round = (value: number) => Math.round(value * 10) / 10;

let server = await start();
await server.client.put("inbox.enabled", true);
const sink = await startSink({ discardData: true, pauseMs: mode === "send" ? 5 : undefined });
try {
  const box = await server.call<Mailbox>("POST", "/mailboxes", {
    address: "team@example.com",
    display_name: "Team",
  });
  if (mode === "send") {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    await server.client.useSink(
      sink.port,
      process.argv[5] === "dkim"
        ? {
            dkim: {
              domain_name: "example.com",
              key_selector: "a",
              private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
            },
          }
        : {},
    );
    const drafts: Array<string> = [];
    while (drafts.length < Number(process.argv[6] ?? 1)) {
      const { uuid } = await server.call<Draft>("POST", "/drafts", {
        mailbox: box.uuid,
        from: box.address,
        to: [{ name: "", address: "ana@example.net" }],
        cc: [],
        bcc: [],
        subject: "Files",
        html: "<p>Hello</p>",
      });
      for (const mebibytes of (process.argv[4] ?? "22,3").split(",")) {
        const form = new FormData();
        form.append("file", new File([randomBytes(Number(mebibytes) * 2 ** 20)], "a.bin"));
        const { cookie, csrf } = server.client.credentials();
        const path = `/drafts/${uuid}/attachments/${crypto.randomUUID()}`;
        const added = await fetch(`${server.origin}${server.inbox}${path}`, {
          method: "PUT",
          headers: { cookie, "x-csrf-token": csrf },
          body: form,
        });
        await added.body?.cancel();
      }
      drafts.push(uuid);
    }
    // A fresh process, so that its peak is the sends' and not the uploads'.
    await server.stop();
    server = await start();
    const seen = await Promise.all(
      drafts.map((uuid) => server.call<Draft>("GET", `/drafts/${uuid}`)),
    );
    // Forgets the peak so far, which is the start's.
    writeFileSync(`/proc/${server.child.pid}/clear_refs`, "5");
    const before = peak(server.child.pid);
    const from = performance.now();
    const answers = await Promise.all(
      seen.map(async (draft) => {
        const answer = await server.client.call(
          `${server.inbox}/drafts/${draft.uuid}/send`,
          "POST",
          {
            revision: draft.revision,
            attachments: draft.attachments.map((file) => file.uuid),
          },
        );
        const { data } = asBody<{ data?: Message }>(await answer.json());
        return data?.status ?? answer.status;
      }),
    );
    console.log({
      answers: answers.join(" "),
      ms: round(performance.now() - from),
      idleMiB: round(before),
      peakMiB: round(peak(server.child.pid)),
    });
  } else if (mode === "drafts") {
    const html = "<p>Some <b>words</b> and more of them.</p>\n".repeat(95_000).slice(0, 3_900_000);
    writeFileSync(`/proc/${server.child.pid}/clear_refs`, "5");
    const before = peak(server.child.pid);
    const from = performance.now();
    const answers = await Promise.all(
      Array.from({ length: Number(process.argv[4] ?? 40) }, async () => {
        const body = JSON.stringify({
          mailbox: box.uuid,
          from: box.address,
          to: [],
          cc: [],
          bcc: [],
          subject: "Large",
          html,
        });
        const { cookie, csrf } = server.client.credentials();
        const answer = await fetch(`${server.origin}${server.inbox}/drafts`, {
          method: "POST",
          headers: { cookie, "x-csrf-token": csrf, "content-type": "application/json" },
          body:
            process.argv[5] === "chunked"
              ? new Blob([body]).stream().pipeThrough(new TransformStream())
              : body,
        });
        await answer.body?.cancel();
        return answer.status;
      }),
    );
    console.log({
      answers: answers.join(" "),
      ms: round(performance.now() - from),
      idleMiB: round(before),
      peakMiB: round(peak(server.child.pid)),
    });
  } else {
    await server.stop();
    const dir = projectDirectory(dataDir, "main");
    const db = openDatabase(dir);
    const store = new InboxStore(db, dir, createRealClock());
    const deliver = createDelivery(store);
    const messages: Array<{ name: string; uuid: string }> = [];
    const paragraph = `<table width="600"><tr><td style="padding:8px" class="x"><p>Some <b>words</b> and <a href="https://example.com/a?b=1">a link</a>.</p></td></tr></table>\n`;
    const kilobytes = (size: number) =>
      paragraph.repeat(Math.ceil((size * 1024) / paragraph.length));
    const shapes = [
      { name: "ordinary, 20 kB", html: kilobytes(20), text: "" },
      { name: "ordinary, 200 kB", html: kilobytes(200), text: "" },
      { name: "ordinary, 2 MB", html: kilobytes(1900), text: "" },
      ...(process.argv[5] === "ordinary" ? [] : [1, 1.9]).flatMap((size) =>
        hostileShapes(size * 2 ** 20).map((shape) => ({
          ...shape,
          name: `${shape.name}, ${Math.round(size)} MB`,
        })),
      ),
    ];
    for (const { name, html, text } of shapes) {
      const stored = await deliver(Buffer.from(mail(html ? { html } : { text })), {
        mailbox: box.uuid,
      });
      // The parser gives up on some of these; the row then holds what it would have stored.
      db.run("UPDATE inbox_messages SET html_body=?,text_body=? WHERE uuid=?", [
        html,
        text.slice(0, 2 ** 20),
        stored.message,
      ]);
      messages.push({ name, uuid: stored.message });
    }
    db.close();
    server = await start();
    const repeats = Number(process.argv[4] ?? 9);
    for (const { name, uuid } of messages) {
      const ordinary = name.startsWith("ordinary");
      const times: Array<number> = [];
      let gap = 0;
      let running = true;
      const ping = async () => {
        while (running) {
          const from = performance.now();
          const answer = await fetch(`${server.origin}/api/health`);
          await answer.body?.cancel();
          gap = Math.max(gap, performance.now() - from);
          await Bun.sleep(5);
        }
      };
      let shown = "";
      const open = async () => {
        while (times.length < (ordinary ? repeats : 1)) {
          const from = performance.now();
          const page = await server.client.call(`${server.inbox}/messages/${uuid}/document`);
          shown = await page.text();
          times.push(performance.now() - from);
        }
        running = false;
      };
      await Promise.all([ping(), open()]);
      times.sort((a, b) => a - b);
      console.log(
        name.padEnd(26),
        `open ${round(must(times[Math.floor(times.length / 2)], "time"))} ms`,
        `longest answer ${round(gap)} ms`,
        shown.includes("could not be shown in full") ? "text only" : "",
      );
    }
  }
} finally {
  await server.stop();
  await sink.close();
  rmSync(dataDir, { recursive: true, force: true });
}
