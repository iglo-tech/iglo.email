// B186 (D206): address validation through the compiled executable, with two projects. The DNS
// server and the disposable lists are loopback fixtures, so nothing here reaches the network.
// Covers the owner's verdicts (a valid Gmail address, a burner domain, a domain that does not
// exist, a blocked address, a blocked domain, an address that hard-bounced in another project), the
// rules API and MCP tool, and the one policy at subscriber create, import, tx and campaign sends.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { instanceCall, instanceLogin } from "@/test/projects/admin-fixture";
import {
  adminCredentials,
  api,
  createApiUser,
  logIn,
  prepareExecutable,
  registerProjects,
  request,
  startInstance,
} from "@/test/projects/fixture";
import type { Credentials } from "@/test/projects/fixture";
import { asBody } from "@/test/read-body";
import { startDnsServer } from "@/test/validation/dns-server";
import type { Zone } from "@/test/validation/dns-server";

setDefaultTimeout(120_000);

const PRIMARY = "127.0.0.1";
const TWO = "two.example.test";

interface Verdict {
  email: string;
  address: string | null;
  valid: boolean;
  reasons: Array<string>;
  rule: { id: number; kind: string; value: string; action: string } | null;
  known_provider: boolean;
  checks: Record<string, string>;
}

const zones = new Map<string, Zone>([
  ["good.test", { mx: ["mx.good.test"] }],
  ["aonly.test", { a: ["192.0.2.10"] }],
  ["nullmx.test", { mx: ["."] }],
  ["flaky.test", { rcode: 2 }],
  ["burner.test", { mx: ["mx.burner.test"] }],
  ["trash.test", { mx: ["mx.trash.test"] }],
  ["blocked.test", { mx: ["mx.blocked.test"] }],
  ["shut.test", { mx: ["mx.shut.test"] }],
  ["xn--mller-kva.test", { mx: ["mx.mller.test"] }],
  ...Array.from({ length: 100 }, (_, index): [string, Zone] => [
    `d${index}.bulk.test`,
    { mx: ["mx.bulk.test"] },
  ]),
]);

let prepared: Awaited<ReturnType<typeof prepareExecutable>>;
let admin: Credentials;
let server: Awaited<ReturnType<typeof startInstance>> | undefined;
let dns: Awaited<ReturnType<typeof startDnsServer>>;
let lists: ReturnType<typeof Bun.serve>;
let listHits = 0;
let port = 0;
const keys = new Map<string, string>();

const must = <T>(value: T | undefined | null): T => {
  if (value === undefined || value === null) {
    throw new Error("missing");
  }
  return value;
};
/** Polls `check` in real time until it answers a value, failing after `wallMs`. */
async function eventually<T>(
  label: string,
  check: () => Promise<T | undefined>,
  wallMs: number,
): Promise<T> {
  const started = performance.now();
  for (;;) {
    const value = await check();
    if (value !== undefined) {
      return value;
    }
    if (performance.now() - started > wallMs) {
      throw new Error(`${label}: not reached in ${wallMs} ms`);
    }
    await Bun.sleep(50);
  }
}
async function call<T>(host: string, method: string, path: string, body?: unknown) {
  const response = await api(port, host, must(keys.get(host)), method, path, body);
  expect({ path, status: response.status, text: response.text }).toEqual({
    path,
    status: 200,
    text: response.text,
  });
  return asBody<{ data: T }>(JSON.parse(response.text)).data;
}
const validate = (host: string, email: string) =>
  call<Verdict>(host, "POST", "/api/validate", { email });

async function setInstance(values: ReadonlyArray<readonly [string, unknown]>) {
  const operator = must((await instanceLogin(port, PRIMARY, admin)).session);
  for (const [name, value] of values) {
    const saved = await instanceCall(
      port,
      PRIMARY,
      operator,
      "PUT",
      `/api/instance/settings/${name}`,
      value,
    );
    expect({ name, status: saved.status }).toEqual({ name, status: 200 });
  }
}

beforeAll(async () => {
  admin = await adminCredentials();
  prepared = await prepareExecutable();
  dns = await startDnsServer(zones);
  lists = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      listHits++;
      const path = new URL(req.url).pathname;
      if (path === "/one.txt") {
        return new Response("# burner domains\n\nburner.test\nBlocked-Too.test # trailing\n");
      }
      if (path === "/two.json") {
        return Response.json(["trash.test", 7, "not a domain"]);
      }
      return new Response("gone", { status: 500 });
    },
  });
  const dataDir = join(prepared.directory, "data");
  registerProjects(dataDir, [
    { slug: "main", name: "Main", hostname: PRIMARY, primary: true },
    { slug: "two", name: "Two", hostname: TWO },
  ]);
  server = await startInstance(prepared.executable, dataDir, admin);
  port = server.port;
  keys.set(PRIMARY, await createApiUser(port, PRIMARY, await logIn(port, PRIMARY, admin), "api-p"));
  keys.set(TWO, await createApiUser(port, TWO, await logIn(port, TWO, admin), "api-two"));
  const base = `http://127.0.0.1:${lists.port}`;
  await setInstance([
    ["validation.disposable_lists", [`${base}/one.txt`, `${base}/two.json`, `${base}/dead.txt`]],
    ["validation.dns_servers", [dns.address]],
    ["bounce.enabled", true],
    ["bounce.webhooks_enabled", true],
    ["validation.enabled", true],
  ]);
  // The refresh starts when validation turns on; the dead list must not hold the others back.
  await eventually(
    "disposable lists fetched",
    async () =>
      (await validate(PRIMARY, "x@burner.test")).reasons.includes("disposable") || undefined,
    20_000,
  );
});

afterAll(async () => {
  const stopped = await server?.stop();
  await lists?.stop(true);
  dns?.close();
  await prepared?.cleanup();
  // The dead list is named once in the attention lines, and nothing else failed.
  expect(stopped?.stderr ?? "").toContain("dead.txt failed: HTTP 500");
});

test("the owner's verdicts: valid Gmail, burner, nonexistent domain, blocked address and domain, bounced", async () => {
  const gmail = await validate(PRIMARY, "Someone@Gmail.com");
  expect(gmail).toMatchObject({
    address: "someone@gmail.com",
    valid: true,
    reasons: [],
    known_provider: true,
    checks: { syntax: "pass", disposable: "skip", dns: "skip", history: "pass" },
  });
  expect(dns.queries.get("gmail")).toBeUndefined();

  expect(await validate(PRIMARY, "x@burner.test")).toMatchObject({
    valid: false,
    reasons: ["disposable"],
    checks: { disposable: "fail", dns: "skip" },
  });
  expect((await validate(PRIMARY, "x@trash.test")).reasons).toEqual(["disposable"]);
  // An entry's case and trailing comment are normalized; a JSON list's non-domains are ignored.
  expect((await validate(PRIMARY, "x@blocked-too.test")).reasons).toEqual(["disposable"]);

  expect(await validate(PRIMARY, "x@nowhere.test")).toMatchObject({
    valid: false,
    reasons: ["no_mail_server"],
    checks: { disposable: "pass", dns: "fail" },
  });
  expect((await validate(PRIMARY, "x@nullmx.test")).reasons).toEqual(["no_mail_server"]);
  // RFC 5321's implicit MX: an A record is enough. A transient DNS failure counts as a pass.
  expect(await validate(PRIMARY, "x@aonly.test")).toMatchObject({
    valid: true,
    checks: { dns: "pass" },
  });
  expect(await validate(PRIMARY, "x@flaky.test")).toMatchObject({
    valid: true,
    checks: { dns: "unknown" },
  });
  expect(await validate(PRIMARY, "not an address")).toMatchObject({
    address: null,
    valid: false,
    reasons: ["invalid_syntax"],
  });

  // Rules written through project two's API apply in the primary project (instance-wide).
  const address = await call<{ id: number; kind: string; value: string }>(
    TWO,
    "POST",
    "/api/address-rules",
    { value: "Spam@Good.test", note: "abuse" },
  );
  expect(address).toMatchObject({ kind: "address", value: "spam@good.test", action: "block" });
  const domain = await call<{ id: number }>(TWO, "POST", "/api/address-rules", {
    value: "@blocked.test",
  });
  expect(await validate(PRIMARY, "spam@good.test")).toMatchObject({
    valid: false,
    reasons: ["blocked"],
    rule: { id: address.id, kind: "address", action: "block" },
  });
  // A domain rule covers its subdomains.
  expect(await validate(PRIMARY, "x@mail.blocked.test")).toMatchObject({
    valid: false,
    reasons: ["blocked"],
    rule: { id: domain.id, kind: "domain", value: "blocked.test" },
  });
  expect((await validate(PRIMARY, "other@good.test")).valid).toBe(true);

  // A hard bounce in project two refuses the address in the primary too; the verdict names no project.
  await call(TWO, "POST", "/api/subscribers", {
    email: "bounced@good.test",
    name: "Bounced",
    status: "enabled",
    lists: [],
  });
  await call(TWO, "POST", "/webhooks/bounce", {
    email: "bounced@good.test",
    type: "hard",
    source: "test",
  });
  expect(await validate(PRIMARY, "bounced@good.test")).toMatchObject({
    valid: false,
    reasons: ["hard_bounced"],
    // A refusal about the person still reports the domain's DNS answer (B188).
    checks: { history: "fail", dns: "pass" },
  });
  // Project two's own subscriber was blocklisted by the bounce action: its own verdict says so too.
  expect((await validate(TWO, "bounced@good.test")).reasons).toEqual([
    "hard_bounced",
    "subscriber_blocklisted",
  ]);
});

test("an allow rule overrides the lists; rules list, replace and delete; batch keeps input order", async () => {
  const allowed = await call<{ id: number }>(PRIMARY, "POST", "/api/address-rules", {
    value: "burner.test",
    action: "allow",
  });
  expect(await validate(PRIMARY, "x@burner.test")).toMatchObject({
    valid: true,
    checks: { disposable: "skip", dns: "skip" },
  });
  // The same value replaces the rule's action instead of adding a second rule.
  const blocked = await call<{ id: number; action: string }>(
    PRIMARY,
    "POST",
    "/api/address-rules",
    { value: "*.burner.test", action: "block" },
  );
  expect(blocked).toMatchObject({ id: allowed.id, action: "block" });
  const page = await call<{ results: Array<{ value: string }>; total: number }>(
    TWO,
    "GET",
    "/api/address-rules?action=block&query=burner",
  );
  expect(page.results.map((rule) => rule.value)).toEqual(["burner.test"]);
  expect(page.total).toBe(1);
  await call(TWO, "DELETE", `/api/address-rules/${allowed.id}`);
  expect(
    (await api(port, TWO, must(keys.get(TWO)), "GET", `/api/address-rules/${allowed.id}`)).status,
  ).toBe(404);
  expect(
    (await api(port, TWO, must(keys.get(TWO)), "POST", "/api/address-rules", { value: "nope" }))
      .status,
  ).toBe(400);

  const batch = await call<Array<Verdict>>(PRIMARY, "POST", "/api/validate/batch", {
    emails: ["a@gmail.com", "b@burner.test", "c@nowhere.test", "bad"],
  });
  expect(batch.map((v) => [v.email, v.valid, v.reasons])).toEqual([
    ["a@gmail.com", true, []],
    ["b@burner.test", false, ["disposable"]],
    ["c@nowhere.test", false, ["no_mail_server"]],
    ["bad", false, ["invalid_syntax"]],
  ]);
  expect(
    (
      await api(port, PRIMARY, must(keys.get(PRIMARY)), "POST", "/api/validate/batch", {
        emails: [],
      })
    ).status,
  ).toBe(400);
});

async function rpc(name: string, args: Record<string, unknown>) {
  const response = await request(port, PRIMARY, "/api/mcp", {
    method: "POST",
    headers: { authorization: must(keys.get(PRIMARY)), "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  return asBody<{ result: { isError?: boolean; structuredContent?: any } }>(await response.json())
    .result;
}

test("MCP: validate_email and the rule tools", async () => {
  const verdict = await rpc("validate_email", { body: { email: "x@trash.test" } });
  expect(verdict.isError).toBeFalsy();
  expect(verdict.structuredContent).toMatchObject({
    data: { valid: false, reasons: ["disposable"] },
  });
  const rule = await rpc("create_address_rule", { body: { value: "mcp@good.test" } });
  expect(rule.structuredContent).toMatchObject({ data: { kind: "address", action: "block" } });
  expect((await validate(TWO, "mcp@good.test")).reasons).toEqual(["blocked"]);
});

test("one policy everywhere: subscriber create, import, tx and campaign sends", async () => {
  const create = (email: string) =>
    api(port, PRIMARY, must(keys.get(PRIMARY)), "POST", "/api/subscribers", {
      email,
      name: "N",
      status: "enabled",
      lists: [],
    });
  for (const [email, message] of [
    ["new@burner.test", "The e-mail address is not accepted (disposable)."],
    ["new@nowhere.test", "The e-mail address is not accepted (no_mail_server)."],
    ["spam@good.test", "The e-mail address is not accepted (blocked)."],
    ["bounced@good.test", "The e-mail address is not accepted (hard_bounced)."],
  ] as const) {
    const refused = await create(email);
    expect({ email, status: refused.status, message: JSON.parse(refused.text).message }).toEqual({
      email,
      status: 400,
      message,
    });
  }
  expect((await create("fine@good.test")).status).toBe(200);

  // Public subscription: the rules, lists and DNS, never stored history.
  const list = await call<{ id: number; uuid: string }>(PRIMARY, "POST", "/api/lists", {
    name: "public",
    type: "public",
    optin: "single",
  });
  const subscribe = (email: string) =>
    request(port, PRIMARY, "/api/public/subscription", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, name: "P", list_uuids: [list.uuid] }),
    });
  expect((await subscribe("pub@burner.test")).status).toBe(400);
  expect((await subscribe("pub@good.test")).status).toBe(200);

  // Transactional: each refused recipient is a skipped send that names why.
  const templates = await call<Array<{ id: number; type: string }>>(
    PRIMARY,
    "GET",
    "/api/templates",
  );
  const tx = await call<{ sends: Array<{ status: string }> }>(PRIMARY, "POST", "/api/tx", {
    subscriber_emails: ["t@burner.test", "spam@good.test", "bounced@good.test", "ok@good.test"],
    template_id: must(templates.find((item) => item.type === "tx")).id,
    async: true,
  });
  expect(tx.sends.map((send) => send.status)).toEqual(["skipped", "skipped", "skipped", "queued"]);
  const sends = await call<{ results: Array<{ to_email: string; skip_reason: string | null }> }>(
    PRIMARY,
    "GET",
    "/api/sends?per_page=100",
  );
  const reasons = Object.fromEntries(sends.results.map((row) => [row.to_email, row.skip_reason]));
  expect(reasons).toMatchObject({
    "t@burner.test": "address_rejected:disposable",
    "spam@good.test": "address_rejected:blocked",
    "bounced@good.test": "address_rejected:hard_bounced",
  });

  // Campaign: a subscriber blocked after it was stored is skipped at its push, with the reason.
  const later = await call<{ id: number }>(PRIMARY, "POST", "/api/subscribers", {
    email: "later@good.test",
    name: "Later",
    status: "enabled",
    lists: [],
  });
  const audience = await call<{ id: number }>(PRIMARY, "POST", "/api/lists", {
    name: "audience",
    type: "private",
    optin: "single",
  });
  await call(PRIMARY, "PUT", "/api/subscribers/lists", {
    ids: [later.id],
    action: "add",
    target_list_ids: [audience.id],
    status: "confirmed",
  });
  await call(PRIMARY, "POST", "/api/address-rules", { value: "later@good.test" });
  const campaign = await call<{ id: number }>(PRIMARY, "POST", "/api/campaigns", {
    name: "blocked later",
    subject: "S",
    lists: [audience.id],
    content_type: "plain",
    type: "regular",
    messenger: "email",
    body: "Body",
  });
  await call(PRIMARY, "PUT", `/api/campaigns/${campaign.id}/status`, { status: "running" });
  const skipped = await eventually(
    "campaign skip recorded",
    async () => {
      const page = await call<{ results: Array<{ subscriber_id: number; reason: string }> }>(
        PRIMARY,
        "GET",
        `/api/campaigns/${campaign.id}/skipped`,
      );
      return page.results.length ? page.results : undefined;
    },
    30_000,
  );
  expect(skipped).toEqual([
    expect.objectContaining({ subscriber_id: later.id, reason: "address_rejected:blocked" }),
  ]);
});

test("an import skips refused lines and names why", async () => {
  const target = await call<{ id: number }>(PRIMARY, "POST", "/api/lists", { name: "imported" });
  const form = new FormData();
  form.append("params", JSON.stringify({ mode: "subscribe", delim: ",", lists: [target.id] }));
  form.append(
    "file",
    new File(
      ["email,name\nkept@good.test,Kept\nburn@burner.test,Burn\nspam@good.test,Spam\n"],
      "file.csv",
    ),
  );
  const started = await request(port, PRIMARY, "/api/import/subscribers", {
    method: "POST",
    headers: { authorization: must(keys.get(PRIMARY)) },
    body: form,
  });
  expect(started.status).toBe(200);
  await eventually(
    "import finished",
    async () => {
      const state = await call<{ status: string }>(PRIMARY, "GET", "/api/import/subscribers");
      return state.status === "finished" || state.status === "failed" ? state : undefined;
    },
    30_000,
  );
  const log = await call<string>(PRIMARY, "GET", "/api/import/subscribers/logs");
  expect(log).toContain("skipping line 2: The e-mail address is not accepted (disposable).");
  expect(log).toContain("skipping line 3: The e-mail address is not accepted (blocked).");
  const found = await call<{ results: Array<{ email: string }> }>(
    PRIMARY,
    "GET",
    `/api/subscribers?list_id=${target.id}&per_page=all`,
  );
  expect(found.results.map((row) => row.email)).toEqual(["kept@good.test"]);
});

test("the public form hides address rules and history; a blocklist import records refused lines", async () => {
  const list = await call<{ uuid: string }>(PRIMARY, "POST", "/api/lists", {
    name: "form",
    type: "public",
    optin: "single",
  });
  const subscribe = (email: string) =>
    request(port, PRIMARY, "/api/public/subscription", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, name: "P", list_uuids: [list.uuid] }),
    });
  const emails = async () =>
    (
      await call<{ results: Array<{ email: string; status: string }> }>(
        PRIMARY,
        "GET",
        "/api/subscribers?per_page=all",
      )
    ).results;
  // An address rule is stored data about a person: the answer is an accepted one, nothing stored.
  await call(PRIMARY, "POST", "/api/address-rules", { value: "hidden@good.test" });
  const hidden = await subscribe("hidden@good.test");
  expect({ status: hidden.status, body: await hidden.json() }).toEqual({
    status: 200,
    body: { data: { has_optin: false } },
  });
  // History is not asked either: an address that bounced elsewhere is taken like any other.
  expect((await subscribe("bounced@good.test")).status).toBe(200);
  // A domain rule says nothing about a person and is refused visibly, with the form's one
  // translated message whatever the reason.
  const domain = await subscribe("p@mail.blocked.test");
  expect({ status: domain.status, body: await domain.json() }).toMatchObject({
    status: 400,
    body: { message: "Invalid email." },
  });
  const stored = (await emails()).map((row) => row.email);
  expect(stored).toContain("bounced@good.test");
  expect(stored).not.toContain("hidden@good.test");

  // An event names its address's refusal like the subscriber API does.
  const refusedEvent = await api(
    port,
    PRIMARY,
    must(keys.get(PRIMARY)),
    "POST",
    "/api/subscriber-events",
    {
      subscriber: { email: "event@burner.test" },
      name: "order_paid",
    },
  );
  expect({ status: refusedEvent.status, message: JSON.parse(refusedEvent.text).message }).toEqual({
    status: 400,
    message: "The e-mail address is not accepted (disposable).",
  });
  // An API subscriber written as blocklisted is a suppression, not checked.
  const suppressed = await api(port, PRIMARY, must(keys.get(PRIMARY)), "POST", "/api/subscribers", {
    email: "suppressed@burner.test",
    name: "S",
    status: "blocklisted",
    lists: [],
  });
  expect(suppressed.status).toBe(200);

  // A blocklist import suppresses: the lines the policy refuses are exactly what it must record.
  expect(
    (await api(port, PRIMARY, must(keys.get(PRIMARY)), "DELETE", "/api/import/subscribers")).status,
  ).toBe(200);
  const form = new FormData();
  form.append("params", JSON.stringify({ mode: "blocklist", delim: ",", lists: [] }));
  form.append(
    "file",
    new File(["email,name\nsuppress@burner.test,B\nhidden@good.test,H\n"], "block.csv"),
  );
  const started = await request(port, PRIMARY, "/api/import/subscribers", {
    method: "POST",
    headers: { authorization: must(keys.get(PRIMARY)) },
    body: form,
  });
  expect(started.status).toBe(200);
  await eventually(
    "blocklist import finished",
    async () => {
      const state = await call<{ status: string }>(PRIMARY, "GET", "/api/import/subscribers");
      return state.status === "finished" || state.status === "failed" ? state : undefined;
    },
    30_000,
  );
  const blocklisted = (await emails()).filter((row) => row.status === "blocklisted");
  expect(blocklisted.map((row) => row.email)).toEqual(
    expect.arrayContaining(["suppress@burner.test", "hidden@good.test"]),
  );
});

test("a corrected address does not inherit its send's bounce", async () => {
  const subscriber = await call<{ id: number }>(PRIMARY, "POST", "/api/subscribers", {
    email: "typo@good.test",
    name: "Typo",
    status: "enabled",
    lists: [],
  });
  const templates = await call<Array<{ id: number; type: string }>>(
    PRIMARY,
    "GET",
    "/api/templates",
  );
  await call(PRIMARY, "POST", "/api/tx", {
    subscriber_emails: ["typo@good.test"],
    template_id: must(templates.find((item) => item.type === "tx")).id,
    async: true,
  });
  const sends = await call<{ results: Array<{ uuid: string; to_email: string }> }>(
    PRIMARY,
    "GET",
    "/api/sends?per_page=100",
  );
  const send = must(sends.results.find((row) => row.to_email === "typo@good.test"));
  await call(PRIMARY, "POST", "/webhooks/bounce", {
    send_uuid: send.uuid,
    type: "hard",
    source: "test",
  });
  expect((await validate(TWO, "typo@good.test")).reasons).toEqual(["hard_bounced"]);
  await call(PRIMARY, "PUT", `/api/subscribers/${subscriber.id}`, {
    email: "fixed@good.test",
    name: "Typo",
    status: "enabled",
    lists: [],
  });
  // The send went to the old address; the corrected one never bounced.
  expect((await validate(TWO, "fixed@good.test")).valid).toBe(true);
});

test("the new permissions: a role without them gets 403", async () => {
  const made = async (path: string, body: unknown) => {
    const response = await api(port, PRIMARY, must(keys.get(PRIMARY)), "POST", path, body);
    expect({ path, status: response.status }).toEqual({ path, status: 200 });
    return asBody<{ data: { id: number; password?: string } }>(JSON.parse(response.text)).data;
  };
  const role = await made("/api/roles/users", {
    name: "b186-readonly",
    permissions: ["address_rules:get"],
  });
  const user = await made("/api/users", {
    username: "b186-readonly",
    type: "api",
    status: "enabled",
    user_role_id: role.id,
  });
  const reader = `Basic ${btoa(`b186-readonly:${must(user.password)}`)}`;
  expect((await api(port, PRIMARY, reader, "GET", "/api/address-rules")).status).toBe(200);
  for (const [method, path, body] of [
    ["POST", "/api/address-rules", { value: "x@good.test" }],
    ["DELETE", "/api/address-rules/1", undefined],
    ["POST", "/api/validate", { email: "x@good.test" }],
    ["POST", "/api/validate/batch", { emails: ["x@good.test"] }],
  ] as const) {
    const response = await api(port, PRIMARY, reader, method, path, body);
    expect({ method, path, status: response.status }).toEqual({ method, path, status: 403 });
  }
});

test("an address literal skips DNS; the syntax still refuses other literals", async () => {
  const before = dns.queries.size;
  for (const email of ["a@[192.0.2.10]", "a@[::ffff:192.0.2.10]"]) {
    expect(await validate(PRIMARY, email)).toMatchObject({
      email,
      valid: true,
      reasons: [],
      checks: { syntax: "pass", dns: "skip" },
    });
  }
  expect(dns.queries.size).toBe(before);
  for (const email of ["a@[IPv6:2001:db8::1]", "a@[2001:db8::1]", "a@[192.0.2.300]"]) {
    expect((await validate(PRIMARY, email)).reasons).toEqual(["invalid_syntax"]);
  }
});

test("the public form answers a rule-blocked address as any other at a refused domain", async () => {
  const list = await call<{ uuid: string }>(PRIMARY, "POST", "/api/lists", {
    name: "form-dns",
    type: "public",
    optin: "single",
  });
  const subscribe = async (email: string) => {
    const response = await request(port, PRIMARY, "/api/public/subscription", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, name: "P", list_uuids: [list.uuid] }),
    });
    return { status: response.status, body: await response.json() };
  };
  await call(PRIMARY, "POST", "/api/address-rules", { value: "ruled@nowhere.test" });
  const refused = { status: 400, body: { message: "Invalid email." } };
  expect(await subscribe("ruled@nowhere.test")).toMatchObject(refused);
  expect(await subscribe("other@nowhere.test")).toMatchObject(refused);
  // The API's verdict names both refusals.
  expect((await validate(PRIMARY, "ruled@nowhere.test")).reasons).toEqual([
    "blocked",
    "no_mail_server",
  ]);
  // An address blocked first, then its whole domain: both get the domain's refusal.
  await call(PRIMARY, "POST", "/api/address-rules", { value: "troll@shut.test" });
  expect(await subscribe("troll@shut.test")).toMatchObject({ status: 200 });
  const domain = await call<{ id: number }>(PRIMARY, "POST", "/api/address-rules", {
    value: "shut.test",
  });
  expect(await subscribe("troll@shut.test")).toMatchObject(refused);
  expect(await subscribe("other@shut.test")).toMatchObject(refused);
  expect(await validate(PRIMARY, "troll@shut.test")).toMatchObject({
    reasons: ["blocked"],
    rule: { id: domain.id, kind: "domain" },
    checks: { dns: "skip" },
  });
  // An address allowed under that blocked domain stays the operator's word (D206): accepted and
  // stored, while the rest of the domain is still refused.
  const vip = await call<{ id: number }>(PRIMARY, "POST", "/api/address-rules", {
    value: "vip@shut.test",
    action: "allow",
  });
  expect(await validate(PRIMARY, "vip@shut.test")).toMatchObject({
    valid: true,
    reasons: [],
    rule: { id: vip.id, kind: "address", action: "allow" },
    checks: { rule: "pass" },
  });
  expect(await subscribe("vip@shut.test")).toMatchObject({ status: 200 });
  expect(await subscribe("other@shut.test")).toMatchObject(refused);
  const stored = await call<{ results: Array<{ email: string }> }>(
    PRIMARY,
    "GET",
    "/api/subscribers?per_page=all",
  );
  const storedEmails = stored.results.map((row) => row.email);
  expect(storedEmails).toContain("vip@shut.test");
  expect(storedEmails).not.toContain("other@shut.test");
  // Under an allowed domain (no mail server here), a blocked address is trusted like the others
  // there: still blocked, answered silently.
  await call(PRIMARY, "POST", "/api/address-rules", { value: "open.test", action: "allow" });
  await call(PRIMARY, "POST", "/api/address-rules", { value: "pest@open.test" });
  expect(await validate(PRIMARY, "pest@open.test")).toMatchObject({
    valid: false,
    reasons: ["blocked"],
    rule: { kind: "address", value: "pest@open.test" },
    checks: { dns: "skip" },
  });
  expect(await subscribe("pest@open.test")).toMatchObject({ status: 200 });
  expect(await subscribe("other@open.test")).toMatchObject({ status: 200 });
});

test("a full batch of new domains asks DNS for every one", async () => {
  const emails = Array.from({ length: 100 }, (_, index) => `x@d${index}.bulk.test`);
  const batch = await call<Array<Verdict>>(PRIMARY, "POST", "/api/validate/batch", { emails });
  expect(batch.map((verdict) => verdict.email)).toEqual(emails);
  expect(new Set(batch.map((verdict) => verdict.checks.dns))).toEqual(new Set(["pass"]));
});

test("a Unicode domain and its ASCII form are one domain to the rules", async () => {
  await call(PRIMARY, "POST", "/api/address-rules", { value: "bücher.test" });
  expect((await validate(PRIMARY, "x@xn--bcher-kva.test")).reasons).toEqual(["blocked"]);
  await call(PRIMARY, "POST", "/api/address-rules", { value: "jo@xn--mller-kva.test" });
  expect(await validate(PRIMARY, "Jo@Müller.test")).toMatchObject({
    reasons: ["blocked"],
    rule: { kind: "address", value: "jo@xn--mller-kva.test" },
  });
});

test("with validation off only the rules apply, and no list is fetched", async () => {
  await setInstance([["validation.enabled", false]]);
  const hits = listHits;
  expect(await validate(PRIMARY, "x@trash.test")).toMatchObject({
    valid: true,
    checks: { disposable: "skip", dns: "skip", history: "skip" },
  });
  expect((await validate(PRIMARY, "bounced@good.test")).valid).toBe(true);
  expect((await validate(PRIMARY, "spam@good.test")).reasons).toEqual(["blocked"]);
  expect(listHits).toBe(hits);
});
