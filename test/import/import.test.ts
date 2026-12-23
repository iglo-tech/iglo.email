// M1.9 behavior through HTTP on a real server process: CSV corners, limits, and what a stop, a
// shutdown or a crash leaves. The corpus shared with upstream is in test/contract/import.ts.
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { provisionApiUser } from "@/test/contract/owned";
import { childCpuMs } from "@/test/cpu-time";
import { cpuProgress, portZeroRootUrl, readyOnPortZero } from "@/test/serve-port";
import { asBody } from "@/test/read-body";
import { untilState } from "@/test/wait";

// A stall fails by name before this timeout, not after a single-file run's 5 s default. A file-level
// setDefaultTimeout overrides `bun run test`'s --timeout too, so this file gets 180 s there as well
// (B118e).
setDefaultTimeout(180_000);

/**
 * The server's CPU time until the first rows count. It checks the whole file before it stores a row,
 * and `imported` stays 0 meanwhile: 2.7 s of CPU time for 30,000 rows, which a busy host can stretch to
 * any length.
 */
const FIRST_ROWS_CPU_MS = 10_000;
/** Real time in which a server that hangs uses no CPU time and answers nothing. */
const HANG_MS = 30_000;

/** Waits until `rows` rows are imported. */
async function rowsImported(
  pid: number,
  status: () => Promise<{ imported: number }>,
  rows: number,
): Promise<void> {
  const label = `${rows} rows imported`;
  const before = childCpuMs(pid);
  let imported = 0;
  let asked: Promise<void> | undefined;
  await untilState(
    async () => {
      asked ??= status().then((answer) => {
        ({ imported } = answer);
        asked = undefined;
      });
      // A server that hangs leaves the question open; the wait goes on and sees no progress.
      await Promise.race([asked, Bun.sleep(1000)]);
      const used = childCpuMs(pid) - before;
      if (imported < rows && used > FIRST_ROWS_CPU_MS) {
        throw new Error(`${label}: only ${imported} after ${used} ms of the server's CPU time`);
      }
      return imported >= rows;
    },
    {
      label,
      progress: () => `${imported} rows, CPU ${cpuProgress(pid)}`,
      stallMs: HANG_MS,
      intervalMs: 1,
    },
  );
}

const subscribe = (lists: number) => ({ mode: "subscribe", delim: ",", lists: [lists] });
const running = async (dataDir: string) => {
  const { child, origin } = await serve(dataDir);
  const c = await client(origin);
  const lists = await c.list("lifecycle");
  expect((await c.post(subscribe(lists), rows("life", 30_000))).status).toBe(200);
  await rowsImported(child.pid, c.status, 100);
  return { child, c };
};

const repository = resolve(import.meta.dir, "../..");
const admin = { user: "fixture-admin", password: "fixture-admin-password" };
const TEMPORARY = ".iglo-email-import";
const directories: Array<string> = [];
const children: Array<ReturnType<typeof Bun.spawn>> = [];

function temporary() {
  const directory = mkdtempSync(join(tmpdir(), "iglo-import-"));
  directories.push(directory);
  return directory;
}
/** The server on port 0 (D144): it names the port the OS gave it, and is ready on that port. */
async function serve(dataDir: string) {
  const child = Bun.spawn(
    [
      process.execPath,
      "src/main.ts",
      "serve",
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--root-url",
      portZeroRootUrl,
      "--data-dir",
      dataDir,
    ],
    {
      cwd: repository,
      env: {
        PATH: process.env.PATH ?? "",
        IGLO_EMAIL_ADMIN_USER: admin.user,
        IGLO_EMAIL_ADMIN_PASSWORD: admin.password,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  children.push(child);
  const { port } = await readyOnPortZero(child);
  return { child, origin: `http://127.0.0.1:${port}` };
}
// The import status and the JSON envelope the routes answer with: the fields the tests assert, not a full schema.
type ImportStatus = { status: string; name: string; imported: number; total: number };
type Envelope<T> = { data: T };
async function client(origin: string, credentials?: { user: string; token: string }) {
  const { user, token } = credentials ?? (await provisionApiUser(origin, admin));
  const authorization = `Basic ${btoa(`${user}:${token}`)}`;
  const call = async <T = unknown>(path: string, method = "GET", body?: unknown) => {
    const form = body instanceof FormData;
    const response = await fetch(`${origin}${path}`, {
      method,
      headers: {
        authorization,
        ...(body === undefined || form ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: form ? body : JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, text, body: text ? asBody<T>(JSON.parse(text)) : null };
  };
  const post = <T = unknown>(params: unknown, content: BlobPart, name = "file.csv") => {
    const data = new FormData();
    data.append("params", JSON.stringify(params));
    data.append("file", new File([content], name));
    return call<T>("/api/import/subscribers", "POST", data);
  };
  const status = async () => {
    const response = await call<Envelope<ImportStatus>>("/api/import/subscribers");
    // A reply without the data envelope is a failure of its own; name it instead of reading `undefined`.
    if (response.body?.data === undefined) {
      throw new Error(`import status answered ${response.status}: ${response.text.slice(0, 300)}`);
    }
    return response.body.data;
  };
  const settled = async () => {
    let current: ImportStatus | undefined;
    // The counts move while the import works: a stall, not a total, ends the wait.
    await untilState(
      async () => {
        current = await status();
        return current.status === "finished" || current.status === "failed";
      },
      {
        label: "Import did not settle",
        progress: () => JSON.stringify(current ?? null),
        stallMs: 30_000,
        intervalMs: 10,
      },
    );
    if (!current) {
      throw new Error("Import did not settle");
    }
    return current;
  };
  const run = async (params: unknown, content: BlobPart, name?: string) => {
    const started = await post(params, content, name);
    expect(started.status).toBe(200);
    const done = await settled();
    const log = (await call<Envelope<string>>("/api/import/subscribers/logs")).body!.data;
    await call("/api/import/subscribers", "DELETE");
    return { ...done, log };
  };
  const list = async (name: string) =>
    (await call<Envelope<{ id: number }>>("/api/lists", "POST", { name })).body!.data.id;
  const subscriber = async (email: string) => {
    const query = encodeURIComponent(`subscribers.email = '${email}'`);
    return (
      await call<
        Envelope<{
          results: Array<{
            id: number;
            uuid: string;
            name: string;
            attribs: Record<string, unknown>;
          }>;
        }>
      >(`/api/subscribers?query=${query}`)
    ).body!.data.results[0]!;
  };
  const subscribers = async () =>
    (await call<Envelope<{ total: number }>>("/api/subscribers?per_page=1")).body!.data.total;
  return { authorization, call, post, status, settled, run, list, subscriber, subscribers };
}
const rows = (label: string, count: number) =>
  `email\n${Array.from({ length: count }, (_, i) => `${label}${i}@example.test\n`).join("")}`;

afterEach(async () => {
  for (const child of children.splice(2)) {
    child.kill("SIGKILL");
    await child.exited;
  }
});
afterAll(async () => {
  for (const child of children.splice(0)) {
    child.kill("SIGKILL");
    await child.exited;
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("one server", () => {
  let c: Awaited<ReturnType<typeof client>>;
  let origin: string;
  let pid: number;
  let dataDir: string;
  let lists: number;
  const subscribe = (extra: Record<string, unknown> = {}) => ({
    mode: "subscribe",
    delim: ",",
    lists: [lists],
    ...extra,
  });
  const leftovers = () => readdirSync(join(dataDir, "projects", "main", TEMPORARY));
  const set = (value: Array<string>) =>
    c.call("/api/settings/privacy.domain_blocklist", "PUT", value);
  const gone = async () => {
    await untilState(() => leftovers().length === 0, {
      label: "temporary files removed",
      progress: () => String(leftovers().length),
    }).catch(() => undefined);
    expect(leftovers()).toEqual([]);
  };
  beforeAll(async () => {
    dataDir = temporary();
    const served = await serve(dataDir);
    ({ origin } = served);
    ({ pid } = served.child);
    c = await client(origin);
    lists = await c.list("import-tests");
  });

  test("Go's CSV rules: quotes, line breaks and the last line", async () => {
    const done = await c.run(
      subscribe(),
      `email,name\r\n"a@example.test","two\r\nlines"\r\nb@example.test,"say ""hi"""\nc@example.test,bare\rcr\r\nd@example.test,last`,
    );
    expect(done).toMatchObject({ status: "finished", imported: 4, total: 5 });
    expect((await c.subscriber("a@example.test")).name).toBe("two\nlines");
    expect((await c.subscriber("b@example.test")).name).toBe('say "hi"');
    expect((await c.subscriber("c@example.test")).name).toBe("bare\rcr");
    expect((await c.subscriber("d@example.test")).name).toBe("last");
  });

  test("a header alone finishes with nothing, and a column name is case-sensitive", async () => {
    expect(await c.run(subscribe(), "email,name\n")).toMatchObject({
      status: "finished",
      total: 0,
      imported: 0,
    });
    const wrong = await c.run(subscribe(), "Email\nx@example.test\n");
    expect(wrong.status).toBe("failed");
    expect(wrong.log).toContain("'email' column not found");
  });

  test("text after a closing quote and an unusable delimiter fail the file", async () => {
    const quote = await c.run(subscribe(), `email,name\nq@example.test,"a"b\n`);
    expect(quote.status).toBe("failed");
    expect(quote.log).toContain("parse error on line 2");
    expect((await c.run(subscribe({ delim: '"' }), "email\n")).status).toBe("failed");
    expect((await c.run(subscribe({ delim: "\n" }), "email\n")).status).toBe("failed");
  });

  test("a bad file writes nothing, even after good rows", async () => {
    const before = await c.subscribers();
    const failed = await c.run(subscribe(), `${rows("early", 1200)}late@example.test,"open\n`);
    expect(failed).toMatchObject({ status: "failed", imported: 0 });
    expect(await c.subscribers()).toBe(before);
  });

  test("a record over the limit fails the file instead of filling memory", async () => {
    const failed = await c.run(
      subscribe(),
      `email,name\nbig@example.test,"${"x".repeat(1_100_000)}`,
    );
    expect(failed.status).toBe("failed");
    expect(failed.log).toContain("record over");
  });

  test("empty fields cannot fill memory: a sparse record or header fails the file", async () => {
    const before = await c.subscribers();
    const commas = ",".repeat(2 * 1024 * 1024);
    const record = await c.run(subscribe(), `email\nsparse-row@example.test\n${commas}\n`);
    expect(record).toMatchObject({ status: "failed", imported: 0 });
    expect(record.log).toContain("record over");
    const header = await c.run(subscribe(), `email${commas}\nsparse-head@example.test\n`);
    expect(header).toMatchObject({ status: "failed", imported: 0 });
    expect(header.log).toContain("record over");
    expect(await c.subscribers()).toBe(before);
  });

  test("a wide file up to the column limit still imports", async () => {
    const done = await c.run(
      subscribe(),
      `email${",".repeat(16_383)}\nwide@example.test${",".repeat(16_383)}\n`,
    );
    expect(done).toMatchObject({ status: "finished", imported: 1 });
  });

  test("attributes obey the API's rules and size", async () => {
    const big = JSON.stringify({ v: "x".repeat(70_000) }).replaceAll('"', '""');
    const deep = `${'{""a"":'.repeat(1100)}1${"}".repeat(1100)}`;
    const done = await c.run(
      subscribe(),
      [
        "email,attributes",
        `big-attr@example.test,"${big}"`,
        `inf-attr@example.test,"{""n"":1e999}"`,
        `nul-attr@example.test,"{""n"":""a\\u0000b""}"`,
        `deep-attr@example.test,"${deep}"`,
        `null-attr@example.test,null`,
        `fine-attr@example.test,"{""n"":{""m"":[1,2]}}"`,
        "",
      ].join("\n"),
    );
    expect(done).toMatchObject({ status: "finished", imported: 6 });
    expect(done.log.match(/skipping invalid attributes JSON/g)).toHaveLength(4);
    for (const label of ["big", "inf", "nul", "deep", "null"]) {
      expect((await c.subscriber(`${label}-attr@example.test`)).attribs).toEqual({});
    }
    expect((await c.subscriber("fine-attr@example.test")).attribs).toEqual({ n: { m: [1, 2] } });
  });

  test("the log keeps no personal data, before or after a wipe", async () => {
    const person = "kept-out@example.test";
    const created = await c.call("/api/subscribers", "POST", {
      email: person,
      name: "Existing",
      lists: [lists],
    });
    expect(created.status).toBe(200);
    expect((await c.call("/api/settings/privacy.allow_wipe", "PUT", true)).status).toBe(200);
    expect(
      (await c.call("/api/settings/privacy.domain_blocklist", "PUT", ["kept-out.test"])).status,
    ).toBe(200);
    const leaks = /kept-out|Private Name|privatevalue|jan-kowalski/;
    const longName = `Private Name ${"n".repeat(2000)}`;
    const content = Buffer.concat([
      Buffer.from(
        [
          "email,name,attributes",
          `not-an-address-kept-out,Private Name,`,
          `kept-out@kept-out.test,Private Name,`,
          `${person},${longName},`,
          `${person},Private Name`,
          `${person},Private Name,{privatevalue}`,
          `${person},Private Name,"{""n"":""private\\u0000value""}"`,
          `kept-out-binary@example.test,Private Name `,
        ].join("\n"),
      ),
      Buffer.from([0xff, 0xfe]),
      Buffer.from(",\n"),
    ]);
    expect((await c.post(subscribe(), content, "jan-kowalski-export.csv")).status).toBe(200);
    const settled = await c.settled();
    expect(settled.status).toBe("finished");
    expect(settled.name).toBe("subscribers.csv");
    const logs = async () =>
      (await c.call<Envelope<string>>("/api/import/subscribers/logs")).body!.data;
    const before = await logs();
    expect(before).toContain("skipping line 7");
    expect(before).toContain("skipping invalid attributes JSON on line 5");
    expect(before).not.toMatch(leaks);
    const { id, uuid } = await c.subscriber(person);
    // B123 (D126): the wipe pairs the subscriber through a marketing send made for them, on a list
    // they are not on, so the send is skipped and mails nothing.
    const other = (
      await c.call<Envelope<{ id: number }>>("/api/lists", "POST", {
        name: "Paired",
        type: "public",
        optin: "single",
      })
    ).body!.data.id;
    const template = (
      await c.call<Envelope<{ id: number }>>("/api/templates", "POST", {
        name: "paired",
        type: "tx",
        subject: "Paired",
        body: "<p>Paired</p>",
      })
    ).body!.data.id;
    const sent = (
      await c.call<Envelope<{ sends: Array<{ id: number }> }>>("/api/tx", "POST", {
        subscriber_id: id,
        template_id: template,
        kind: "marketing",
        list_id: other,
      })
    ).body!.data.sends[0]!.id;
    const sendUuid = (await c.call<Envelope<{ uuid: string }>>(`/api/sends/${sent}`)).body!.data
      .uuid;
    const wiped = await fetch(`${origin}/m/${sendUuid}/wipe/${uuid}?confirm=true`, {
      method: "POST",
      headers: { "sec-fetch-site": "same-origin" },
    });
    expect(wiped.status).toBe(200);
    expect(await c.subscriber(person)).toBeUndefined();
    expect(await logs()).not.toMatch(leaks);
    await c.call("/api/import/subscribers", "DELETE");
    await c.call("/api/settings/privacy.domain_blocklist", "PUT", []);
    // A file with no header row puts its first address where a column name belongs.
    const headerless = await c.run(subscribe(), `${person},Private Name\n`);
    expect(headerless.status).toBe("failed");
    expect(headerless.log).toContain("'email' column not found");
    expect(headerless.log).not.toMatch(leaks);
  });

  test("trailing delimiters count toward the record limit", async () => {
    const delimiters = ",".repeat(16_000);
    const cell = "x".repeat(1024 * 1024 - 16_000 + 16);
    const done = await c.run(subscribe(), `email,notes\nbound@example.test,${cell}${delimiters}\n`);
    expect(done).toMatchObject({ status: "failed", imported: 0 });
  });

  test("a long name is a bad row", async () => {
    const done = await c.run(subscribe(), `email,name\nlong@example.test,${"n".repeat(2001)}\n`);
    expect(done).toMatchObject({ status: "finished", imported: 0 });
    expect(done.log).toContain("Invalid name");
  });

  test("the domain settings apply to each row", async () => {
    expect((await set(["blocked.test"])).status).toBe(200);
    try {
      const done = await c.run(subscribe(), "email\nno@blocked.test\nyes@allowed.test\n");
      expect(done).toMatchObject({ status: "finished", imported: 1 });
      expect(done.log).toContain("skipping line 1");
    } finally {
      await set([]);
    }
  });

  test("a list that does not exist fails the import and writes nothing", async () => {
    const before = await c.subscribers();
    const failed = await c.run(subscribe({ lists: [999_999] }), "email\nghost@example.test\n");
    expect(failed).toMatchObject({ status: "failed", imported: 0 });
    expect(await c.subscribers()).toBe(before);
  });

  test("the list's date moves when an import finishes", async () => {
    const id = await c.list("import-date");
    const before = (await c.call<Envelope<{ updated_at: string }>>(`/api/lists/${id}`)).body!.data
      .updated_at;
    await Bun.sleep(5);
    await c.run(subscribe({ lists: [id] }), "email\ndated@example.test\n");
    expect(
      (await c.call<Envelope<{ updated_at: string }>>(`/api/lists/${id}`)).body!.data.updated_at >
        before,
    ).toBe(true);
  });

  test("the log keeps its end when a file has more bad rows than it holds", async () => {
    const bad = `email,name\n${"not-an-email,x\n".repeat(60_000)}`.replaceAll(
      "x\n",
      `${"y".repeat(100)}\n`,
    );
    const done = await c.run(subscribe(), bad);
    expect(done.status).toBe("finished");
    expect(done.log.length).toBeLessThanOrEqual(1024 * 1024);
    expect(done.log).toContain("skipping line 60000");
    expect(done.log).toContain("imported finished");
  });

  test("a broken form is refused and leaves no file", async () => {
    const call = (headers: Record<string, string>, body: BodyInit) =>
      fetch(`${origin}/api/import/subscribers`, {
        method: "POST",
        headers: { authorization: c.authorization, ...headers },
        body,
      });
    const truncated = await call(
      { "content-type": "multipart/form-data; boundary=x" },
      `--x\r\nContent-Disposition: form-data; name="file"; filename="a.csv"\r\n\r\nemail\n`,
    );
    expect(truncated.status).toBe(400);
    expect((await truncated.json()).message).toContain("Invalid params");
    const noBoundary = await call({ "content-type": "multipart/form-data" }, "x");
    expect(noBoundary.status).toBe(400);
    const json = await call({ "content-type": "application/json" }, "{}");
    expect(json.status).toBe(400);
    expect(leftovers()).toEqual([]);
    expect((await c.status()).status).toBe("none");
  });

  test("parts may come in any order, with other fields around them", async () => {
    const boundary = "----import";
    const body = [
      `--${boundary}\r\nContent-Disposition: form-data; name="other"\r\n\r\nignored`,
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="dir/parts.csv"\r\n` +
        `Content-Type: text/csv\r\n\r\nemail\r\nparts@example.test\r\n`,
      `--${boundary}\r\nContent-Disposition: form-data; name="params"\r\n\r\n` +
        JSON.stringify(subscribe()),
      `--${boundary}--\r\n`,
    ].join("\r\n");
    const response = await fetch(`${origin}/api/import/subscribers`, {
      method: "POST",
      headers: {
        authorization: c.authorization,
        "content-type": `multipart/form-data; boundary=${boundary}`,
      },
      body,
    });
    expect(response.status).toBe(200);
    expect(await c.settled()).toMatchObject({ imported: 1 });
    await c.call("/api/import/subscribers", "DELETE");
  });

  test("a boundary split across network chunks is still found", async () => {
    const boundary = "split-boundary";
    const text =
      `--${boundary}\r\nContent-Disposition: form-data; name="params"\r\n\r\n` +
      `${JSON.stringify(subscribe())}\r\n--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="split.csv"\r\n\r\n` +
      `email\nsplit@example.test\n\r\n--${boundary}--\r\n`;
    const bytes = new TextEncoder().encode(text);
    let at = 0;
    const response = await fetch(`${origin}/api/import/subscribers`, {
      method: "POST",
      headers: {
        authorization: c.authorization,
        "content-type": `multipart/form-data; boundary=${boundary}`,
      },
      body: new ReadableStream({
        async pull(controller) {
          if (at >= bytes.length) {
            return controller.close();
          }
          controller.enqueue(bytes.subarray(at, at + 7));
          at += 7;
          await Bun.sleep(0);
        },
      }),
    });
    expect(response.status).toBe(200);
    expect(await c.settled()).toMatchObject({ imported: 1 });
    await c.call("/api/import/subscribers", "DELETE");
  });

  test("one upload at a time, and an abandoned one gives its place back", async () => {
    const abort = new AbortController();
    const held = new TransformStream<Uint8Array>();
    const writer = held.writable.getWriter();
    const first = fetch(`${origin}/api/import/subscribers`, {
      method: "POST",
      headers: {
        authorization: c.authorization,
        "content-type": "multipart/form-data; boundary=x",
      },
      body: held.readable,
      signal: abort.signal,
    }).catch(() => null);
    await writer.write(
      new TextEncoder().encode(
        `--x\r\nContent-Disposition: form-data; name="file"; filename="a.csv"\r\n\r\nemail\n`,
      ),
    );
    // The upload's temporary file appears once the first request has started streaming.
    await untilState(() => leftovers().length === 1, {
      label: "upload temporary file",
      progress: () => String(leftovers().length),
    }).catch(() => undefined);
    expect(leftovers()).toHaveLength(1);
    const second = await c.post<{ message: string }>(subscribe(), "email\n");
    expect(second.status).toBe(400);
    expect(second.body!.message).toContain("already running");
    abort.abort();
    await first;
    await untilState(() => leftovers().length === 0, {
      label: "aborted upload removed",
      progress: () => String(leftovers().length),
      intervalMs: 20,
    }).catch(() => undefined);
    expect(leftovers()).toEqual([]);
    expect((await c.run(subscribe(), "email\nafter-abort@example.test\n")).imported).toBe(1);
  });

  test("the temporary file goes on finish, stop and failure", async () => {
    // The status is published just before the file goes.
    await c.run(subscribe(), "email\ntemp1@example.test\n");
    await gone();
    await c.run(subscribe(), "name\nA\n");
    await gone();
    expect((await c.post(subscribe(), rows("temp-stop", 3000))).status).toBe(200);
    await c.call("/api/import/subscribers", "DELETE");
    await c.settled();
    await c.call("/api/import/subscribers", "DELETE");
    await gone();
  });

  test("a stop lands between batches: the count and the rows agree", async () => {
    const before = await c.subscribers();
    expect((await c.post(subscribe(), rows("between", 20_000))).status).toBe(200);
    await rowsImported(pid, c.status, 300);
    await c.call("/api/import/subscribers", "DELETE");
    const done = await c.settled();
    expect(done.status).toBe("finished");
    expect(done.imported % 100).toBe(0);
    expect(done.imported).toBeLessThan(20_000);
    expect((await c.subscribers()) - before).toBe(done.imported);
    await c.call("/api/import/subscribers", "DELETE");
  });
});

describe("process lifecycle", () => {
  test("SIGTERM stops an import between batches and the next start is clean", async () => {
    const dataDir = temporary();
    const { child, c } = await running(dataDir);
    child.kill("SIGTERM");
    expect(await child.exited).toBe(0);
    expect(readdirSync(join(dataDir, "projects", "main", TEMPORARY))).toEqual([]);
    const next = await serve(dataDir);
    const again = await client(next.origin, {
      user: "m13-contract-api",
      token: tokenOf(c),
    });
    expect(await again.status()).toEqual({ name: "", total: 0, imported: 0, status: "none" });
    expect((await again.subscribers()) % 100).toBe(0);
  });

  test("after a crash nothing resumes and the sweep removes the upload", async () => {
    const dataDir = temporary();
    const { child, c } = await running(dataDir);
    child.kill("SIGKILL");
    await child.exited;
    expect(readdirSync(join(dataDir, "projects", "main", TEMPORARY))).toHaveLength(1);
    const next = await serve(dataDir);
    expect(readdirSync(join(dataDir, "projects", "main", TEMPORARY))).toEqual([]);
    const again = await client(next.origin, {
      user: "m13-contract-api",
      token: tokenOf(c),
    });
    expect((await again.status()).status).toBe("none");
    const count = await again.subscribers();
    expect(count % 100).toBe(0);
    await Bun.sleep(200);
    expect(await again.subscribers()).toBe(count);
  });
});

/** The API token survives a restart; the first client read it once. */
const tokenOf = (c: Awaited<ReturnType<typeof client>>) =>
  atob(c.authorization.slice("Basic ".length)).split(":")[1]!;
