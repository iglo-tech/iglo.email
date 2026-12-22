// D210: the instance Settings page's SMTP test logs in with the password a send would use. A masked or
// blank password of a saved server is the stored one, for the server it was stored for; a project's
// own SMTP test reads no instance secret. The sink records the login it receives.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { createServer } from "node:net";
import type { Socket } from "node:net";
import { createRealClock } from "@/clock";
import {
  PRIMARY,
  openLifecycle,
  projectCall,
  projectSession,
} from "@/test/projects/lifecycle-fixture";
import type { LifecycleFixture } from "@/test/projects/lifecycle-fixture";
import { asBody, readJson } from "@/test/read-body";

setDefaultTimeout(60_000);

const USER = "synthetic-user";
const SECRET = "synthetic-smtp-password";

/** A loopback server that takes AUTH PLAIN for USER and SECRET only, and records each login. */
async function authSink() {
  const logins: Array<string> = [];
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => sockets.delete(socket));
    socket.setEncoding("latin1");
    let buffer = "";
    let inData = false;
    socket.write("220 auth.test ESMTP\r\n");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      for (let end = buffer.indexOf("\r\n"); end >= 0; end = buffer.indexOf("\r\n")) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const verb = line.slice(0, 4).toUpperCase();
        if (inData) {
          if (line === ".") {
            inData = false;
            socket.write("250 queued\r\n");
          }
        } else if (verb === "EHLO") {
          socket.write("250-auth.test\r\n250 AUTH PLAIN\r\n");
        } else if (verb === "AUTH") {
          const [, user = "", password = ""] = Buffer.from(line.split(" ")[2] ?? "", "base64")
            .toString()
            .split("\0");
          logins.push(password);
          socket.write(user === USER && password === SECRET ? "235 ok\r\n" : "535 refused\r\n");
        } else if (verb === "DATA") {
          inData = true;
          socket.write("354 go\r\n");
        } else if (verb === "QUIT") {
          socket.end("221 bye\r\n");
        } else {
          socket.write("250 ok\r\n");
        }
      }
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("missing sink address");
  }
  return {
    port: address.port,
    /** The passwords received since the last call. */
    logins: () => logins.splice(0),
    async close() {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

type Server = Record<string, unknown>;
let f: LifecycleFixture;
let sink: Awaited<ReturnType<typeof authSink>>;
let other: Awaited<ReturnType<typeof authSink>>;
let server: Server;

beforeAll(async () => {
  sink = await authSink();
  other = await authSink();
  f = await openLifecycle(createRealClock());
  const read = async () =>
    (
      await readJson<{ data: { smtp: Array<Server> } }>(
        await f.call("GET", "/api/instance/settings"),
      )
    ).data.smtp;
  const [seeded] = await read();
  const saved = await f.call("PUT", "/api/instance/settings/smtp", [
    {
      ...seeded,
      enabled: true,
      host: "127.0.0.1",
      port: sink.port,
      auth_protocol: "plain",
      tls_type: "none",
      username: USER,
      password: SECRET,
    },
  ]);
  expect(saved.status).toBe(200);
  server = (await read())[0]!;
  expect(server.password).toBe("•".repeat(SECRET.length));
});
afterAll(async () => {
  await f?.close();
  await sink?.close();
  await other?.close();
});

async function check(change: Server) {
  const response = await f.call("POST", "/api/instance/settings/smtp/test", {
    ...server,
    ...change,
    email: "recipient@example.test",
  });
  return { status: response.status, text: await response.text() };
}

test("a saved server tested as read logs in with its stored password, and so does a blank one", async () => {
  for (const change of [{}, { password: "" }, { password: null }, { password: "•" }]) {
    expect({ change, ...(await check(change)) }).toMatchObject({ change, status: 200 });
    expect(sink.logins()).toEqual([SECRET]);
  }
});

test("a typed password is the one tested, right or wrong", async () => {
  expect((await check({ password: "wrong-password" })).status).toBe(500);
  expect(sink.logins()).toContain("wrong-password");
  expect((await check({ password: SECRET, uuid: "" })).status).toBe(200);
  expect(sink.logins()).toEqual([SECRET]);
});

test("a stored password is not sent to a server or under a login it was not stored for", async () => {
  for (const change of [
    { port: other.port },
    { host: "localhost" },
    { username: "someone-else" },
    { auth_protocol: "login" },
    { tls_type: "STARTTLS" },
    { tls_skip_verify: true },
  ]) {
    for (const password of [server.password, ""]) {
      const answer = await check({ ...change, password });
      expect({ change, status: answer.status }).toEqual({ change, status: 400 });
      expect(answer.text).toContain("Enter the password");
    }
  }
  expect(sink.logins()).toEqual([]);
  expect(other.logins()).toEqual([]);
});

test("a mask for a server that is not saved is refused before a connection", async () => {
  for (const uuid of ["", "synthetic-unknown-uuid"]) {
    const answer = await check({ uuid });
    expect(answer.status).toBe(400);
    expect(answer.text).toContain("Enter the password");
  }
  expect(sink.logins()).toEqual([]);
});

test("a project's SMTP test never uses the instance's stored password", async () => {
  const session = await projectSession(f, PRIMARY);
  const send = (password: string) =>
    projectCall(f, PRIMARY, session, "POST", "/api/settings/smtp/test", {
      ...server,
      password,
      email: "recipient@example.test",
    });
  const masked = await send(String(server.password));
  expect(masked.status).toBe(400);
  expect(asBody<{ message: string }>(JSON.parse(masked.text)).message).toContain(
    "Enter the password",
  );
  expect(sink.logins()).toEqual([]);
  // A blank one is tested as posted, as listmonk does: the server refuses it.
  expect((await send("")).status).toBe(500);
  expect(sink.logins()).not.toContain(SECRET);
  expect((await send(SECRET)).status).toBe(200);
});
