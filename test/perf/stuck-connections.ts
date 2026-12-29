// B193a measurement (docs/perf/B193a-stuck-message.md): what a campaign loses on a mail server that is
// slow or stuck, against any compiled executables, through HTTP and a loopback mail server only. How the
// messages ended is read from the data directory afterwards.
//
// Usage: bun test/perf/stuck-connections.ts <label>=<executable> [<label>=<executable> ...]
//
// Every scenario runs for every executable at the same time, each with an instance and a mail server of
// its own: they wait nearly all the time. It takes about two minutes, the time two batches need on a server that
// never answers. One JSON line per run goes to stdout.
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { projectDirectory } from "@/projects/layout";
import { endsWithParent } from "@/test/ends-with-parent";
import { connectionsTo } from "@/test/messaging/connections";
import { asBody } from "@/test/read-body";
import { portZeroRootUrl, readyOnPortZero, stopChild } from "@/test/serve-port";
import { instanceClient } from "@/test/settings/instance-client";
import { untilState } from "@/test/wait";

const READERS = 150;
const token = "Measure0123456789Measure0123456789Measure0123456";
const admin = { user: "measure-admin", password: "measure-admin-password" };

const STUCK = "stuck@measure.test";
/** The time until the reply to a message; `never`, or `stuck`: a line every 10 s and no end. */
type Pace = (to: string) => number | "never" | "stuck";
const scenarios: Record<string, { rate: number; connections: number; pace: Pace }> = {
  "1.5 s per message, 100/s, 2 connections": { rate: 100, connections: 2, pace: () => 1500 },
  "1.5 s per message, 14/s, 10 connections": { rate: 14, connections: 10, pace: () => 1500 },
  "silent after DATA, 100/s, 2 connections": { rate: 100, connections: 2, pace: () => "never" },
  // The transactional message is on a connection for 30 s when the campaign starts.
  "a stuck transactional message, 0.5 s for the others, 100/s, 2 connections": {
    rate: 100,
    connections: 2,
    pace: (to) => (to === STUCK ? "stuck" : 500),
  },
};

async function mailServer(pace: Pace) {
  const received: Array<string> = [];
  const accepted: Array<string> = [];
  const replies = new Set<ReturnType<typeof setTimeout>>();
  const sockets = new Set<Socket>();
  const seen = { connections: 0, most: 0 };
  let port = 0;
  const server = createServer((socket) => {
    seen.connections += 1;
    seen.most = Math.max(seen.most, connectionsTo(port));
    sockets.add(socket);
    let timer: ReturnType<typeof setInterval> | undefined;
    socket.on("error", () => {});
    socket.on("close", () => {
      sockets.delete(socket);
      clearInterval(timer);
    });
    socket.setEncoding("latin1");
    socket.write("220 measure.test ESMTP\r\n");
    let [buffer, to, isData] = ["", "", false];
    const command = (line: string) => {
      const verb = line.slice(0, 4).toUpperCase();
      to = /^RCPT TO:<([^>]*)>/i.exec(line)?.[1] ?? to;
      isData = verb === "DATA";
      socket.write(isData ? "354 go\r\n" : verb === "QUIT" ? "221 bye\r\n" : "250 ok\r\n");
      if (verb === "QUIT") {
        socket.end();
      }
    };
    const taken = () => {
      isData = false;
      const reader = to;
      received.push(reader);
      const time = pace(reader);
      if (time === "stuck") {
        timer = setInterval(() => socket.write("250-still working\r\n"), 10_000);
      } else if (time !== "never") {
        const reply = setTimeout(() => {
          replies.delete(reply);
          accepted.push(reader);
          if (!socket.destroyed) {
            socket.write("250 queued\r\n");
          }
        }, time);
        replies.add(reply);
      }
    };
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      for (let at = buffer.indexOf("\r\n"); at >= 0; at = buffer.indexOf("\r\n")) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        if (!isData) {
          command(line);
        } else if (line === ".") {
          taken();
        }
      }
    });
  });
  await new Promise<void>((done) => {
    server.listen(0, "127.0.0.1", done);
  });
  ({ port } = asBody<{ port: number }>(server.address()));
  return {
    port,
    received,
    accepted,
    pending: () => replies.size,
    seen,
    async close() {
      replies.forEach((reply) => clearTimeout(reply));
      sockets.forEach((socket) => socket.destroy());
      await new Promise<void>((done) => {
        server.close(() => done());
      });
    },
  };
}

async function run(label: string, executable: string, name: string) {
  const { rate, connections, pace } = scenarios[name]!;
  const mail = await mailServer(pace);
  const dataDir = mkdtempSync(join(tmpdir(), "stuck-connections-"));
  const child = Bun.spawn(
    endsWithParent(
      resolve(executable),
      "--port",
      "0",
      "--root-url",
      portZeroRootUrl,
      "--data-dir",
      dataDir,
    ),
    {
      env: {
        PATH: "",
        IGLO_EMAIL_ADMIN_USER: admin.user,
        IGLO_EMAIL_ADMIN_PASSWORD: admin.password,
        IGLO_EMAIL_API_USER: "measure-api",
        IGLO_EMAIL_API_TOKEN: token,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const errors = new Response(child.stderr).text();
  try {
    const { port } = await readyOnPortZero(child);
    const origin = `http://127.0.0.1:${port}`;
    const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
      const response = await fetch(`${origin}${path}`, {
        method,
        keepalive: false,
        headers: {
          authorization: `token measure-api:${token}`,
          "content-type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (response.status !== 200) {
        throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
      }
      return asBody<{ data: T }>(await response.json()).data;
    };
    const instance = await instanceClient(origin, admin);
    await instance.useSink(mail.port, { max_conns: connections });
    await instance.put("messaging.max_send_rate", rate);
    const list = await call<{ id: number }>("POST", "/api/lists", {
      name: "Measure",
      type: "private",
      optin: "single",
    });
    for (let n = 0; n < READERS; n++) {
      await call("POST", "/api/subscribers", {
        email: `reader${n}@measure.test`,
        name: "Reader",
        status: "enabled",
        lists: [list.id],
        preconfirm_subscriptions: true,
      });
    }
    const { id } = await call<{ id: number }>("POST", "/api/campaigns", {
      name: "Measure",
      subject: "Measure",
      lists: [list.id],
      content_type: "plain",
      body: "Hello",
    });
    if (pace(STUCK) === "stuck") {
      const templates = await call<Array<{ id: number; type: string }>>("GET", "/api/templates");
      await call("POST", "/api/tx", {
        subscriber_email: STUCK,
        template_id: templates.find((template) => template.type === "tx")?.id,
        async: true,
      });
      await untilState(() => mail.received.includes(STUCK), {
        label: `${label}: transactional DATA`,
      });
      await Bun.sleep(30_000);
    }
    const started = performance.now();
    await call("PUT", `/api/campaigns/${id}/status`, { status: "running" });
    const state = () =>
      call<{ status: string; sent: number; to_send: number }>("GET", `/api/campaigns/${id}`);
    await untilState(async () => (await state()).status !== "running", {
      label: `${label}: ${name}`,
      // Nothing is sent to a server that never answers; track both delivered count and DATA arrivals
      // so bounded wait-retry rounds (D216, B193b) show continuous progress without false stalls.
      stallMs: 180_000,
      intervalMs: 500,
      progress: async () => `${(await state()).sent}:${mail.received.length}`,
    });
    const seconds = (performance.now() - started) / 1000;
    const { status, sent } = await state();
    // Count acceptances even when the client has already given up on the final reply.
    await untilState(() => mail.pending() === 0, {
      label: `${label}: late replies`,
      progress: () => String(mail.pending()),
    });
    const readers = mail.received.filter((to) => to !== STUCK);
    const db = new Database(join(projectDirectory(dataDir, "main"), "iglo-email.db"), {
      readonly: true,
    });
    const ended = Object.fromEntries(
      db
        .query<{ status: string; n: number }, []>(
          "SELECT status, count(*) AS n FROM campaign_deliveries GROUP BY status",
        )
        .all()
        .map((row) => [row.status, row.n]),
    );
    db.close();
    const { results } = await call<{ results: Array<{ status: string }> }>("GET", "/api/sends");
    return {
      label,
      scenario: name,
      ...(results[0]
        ? { transactional: results[0].status, txAttempts: mail.received.length - readers.length }
        : {}),
      seconds: +seconds.toFixed(1),
      status,
      sent,
      failed: ended.failed ?? 0,
      unknown: ended.unknown ?? 0,
      reachedData: readers.length,
      acceptedByServer: mail.accepted.length,
      twice: readers.length - new Set(readers).size,
      connectionsOpened: mail.seen.connections,
      mostOpen: mail.seen.most,
    };
  } finally {
    await stopChild(child, "SIGTERM", 10_000);
    await errors;
    await mail.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

const sides = process.argv.slice(2).map((argument) => argument.split("="));
if (sides.length === 0 || sides.some((side) => side.length !== 2)) {
  throw new Error("Usage: bun test/perf/stuck-connections.ts <label>=<executable> ...");
}
await Promise.all(
  sides.flatMap(([label, executable]) =>
    Object.keys(scenarios).map(async (name) => {
      console.log(JSON.stringify(await run(label!, executable!, name)));
    }),
  ),
);
