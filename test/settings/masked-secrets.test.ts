// D210: a settings GET serves each secret as a mask of `•`, and a save that sends the mask back keeps
// the stored secret, as a blank does. The requests go through the settings APIs; the stored values are
// read from the databases, because every read over HTTP masks them and a mask looks the same whether
// it hides the secret or another mask.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import { openDatabase } from "@/db/connection";
import { INSTANCE_DATABASE } from "@/projects/layout";
import { admin, api, get, login } from "@/test/admin/support";
import type { Fixture } from "@/test/admin/support";
import { asBody, readJson } from "@/test/read-body";
import { startUserFixture } from "@/test/users/fixture";

const INSTANCE = "/api/instance/settings";
const PROJECT = "/api/settings";
type Settings = Record<string, any>;

let f: Fixture;
let cookie = "";
beforeEach(async () => {
  f = await startUserFixture();
  cookie = (await login(f, admin.user, admin.password)).cookie;
});
afterEach(() => f.close());

async function read(path: string): Promise<Settings> {
  const response = await get(f, path, cookie);
  expect(response.status).toBe(200);
  return (await readJson<{ data: Settings }>(response)).data;
}
const save = (path: string, body: unknown) => api(f, cookie, path, "PUT", body);
async function saved(path: string, body: unknown): Promise<void> {
  const response = await save(path, body);
  expect({ path, status: response.status, body: await response.text() }).toMatchObject({
    path,
    status: 200,
  });
}

/** One setting as its database holds it. */
function stored(side: "instance" | "project", key: string): any {
  const db =
    side === "instance"
      ? openDatabase(join(f.persisted.dataDir, "instance"), INSTANCE_DATABASE)
      : openDatabase(f.persisted.dataDir);
  try {
    const row = asBody<{ value: string }>(
      db.query("SELECT value FROM settings WHERE key = ?").get(key),
    );
    return JSON.parse(row.value);
  } finally {
    db.close();
  }
}

const mask = (secret: string) => "•".repeat(secret.length);
const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

/** Every masked instance secret: where it is in a settings object, and a value to store. */
const instanceSecrets: Array<{
  name: string;
  key: string;
  secret: string;
  next: string;
  at: (value: any) => unknown;
  put: (value: any, secret: string) => unknown;
}> = [
  ...["smtp", "bounce.mailboxes", "messengers"].map((key) => ({
    name: `${key} password`,
    key,
    secret: `synthetic-${key}-password`,
    next: `replaced-${key}-password`,
    at: (value: any): unknown => value[0].password,
    put: (value: any, secret: string): unknown =>
      asBody<Array<Settings>>(value).map((item, n) =>
        n === 0 ? { ...item, password: secret } : item,
      ),
  })),
  ...["upload.s3.aws_secret_access_key", "bounce.sendgrid_key"].map((key) => ({
    name: key,
    key,
    secret: `synthetic-${key}`,
    next: `replaced-${key}`,
    at: (value: any): unknown => value,
    put: (_value: any, secret: string): unknown => secret,
  })),
  ...(
    [
      ["bounce.azure", "shared_secret"],
      ["bounce.postmark", "password"],
      ["bounce.forwardemail", "key"],
      ["bounce.lettermint", "key"],
      ["security.oidc", "client_secret"],
    ] as const
  ).map(([key, field]) => ({
    name: `${key} ${field}`,
    key,
    secret: `synthetic-${key}-${field}`,
    next: `replaced-${key}-${field}`,
    at: (value: any): unknown => value[field],
    put: (value: any, secret: string): unknown => ({ ...value, [field]: secret }),
  })),
];

const messenger = {
  uuid: "",
  enabled: false,
  name: "masked-chat",
  root_url: "https://chat.example.test",
  username: "masked-bot",
  password: "",
  max_conns: 10,
  timeout: "5s",
  max_msg_retries: 2,
};
const hcaptcha = (settings: Settings, secret: string): unknown => ({
  ...settings["security.captcha"],
  hcaptcha: { ...settings["security.captcha"].hcaptcha, secret },
});

/** Stores a known value in every secret of `instanceSecrets`. */
async function storeInstanceSecrets(): Promise<void> {
  const body = await read(INSTANCE);
  body.messengers = [messenger];
  for (const { key, secret, put } of instanceSecrets) {
    body[key] = put(body[key] ?? "", secret);
  }
  await saved(INSTANCE, body);
}

test("an instance settings read saved back unchanged keeps every stored secret", async () => {
  await storeInstanceSecrets();
  // Twice, as a client that saves on a schedule does.
  for (let round = 0; round < 2; round++) {
    await saved(INSTANCE, await read(INSTANCE));
    for (const { name, key, secret, at } of instanceSecrets) {
      expect({ name, value: at(stored("instance", key)) }).toEqual({ name, value: secret });
    }
  }
});

test("a server's masked DKIM key sent back keeps the stored key", async () => {
  const body = await read(INSTANCE);
  body.smtp[0].password = "synthetic-smtp-password";
  body.smtp[0].dkim = {
    domain_name: "example.test",
    key_selector: "masked",
    private_key: privateKey,
  };
  await saved(INSTANCE, body);
  await saved(INSTANCE, await read(INSTANCE));
  expect(stored("instance", "smtp")[0].dkim.private_key).toBe(privateKey);
  // Another selector for the same key: the mask still stands for it.
  const { smtp } = await read(INSTANCE);
  smtp[0].dkim.key_selector = "moved";
  await saved(`${INSTANCE}/smtp`, smtp);
  expect(stored("instance", "smtp")[0].dkim).toEqual({
    domain_name: "example.test",
    key_selector: "moved",
    private_key: privateKey,
  });
  smtp[0].dkim = null;
  await saved(`${INSTANCE}/smtp`, smtp);
  expect(stored("instance", "smtp")[0].dkim).toBeUndefined();
});

test("each instance secret by its own key: the mask and a blank keep it, a new value replaces it", async () => {
  await storeInstanceSecrets();
  for (const { name, key, secret, next, at, put } of instanceSecrets) {
    const served = (await read(INSTANCE))[key];
    expect({ name, value: at(served) }).toEqual({ name, value: mask(secret) });
    // A mask of another length, as a client with an older read sends, still means "keep".
    for (const kept of [mask(secret), "•", ""]) {
      await saved(`${INSTANCE}/${key}`, put(served, kept));
      expect({ name, kept, value: at(stored("instance", key)) }).toEqual({
        name,
        kept,
        value: secret,
      });
    }
    // Only a value that is all mask means "keep": one that holds other characters is a new secret.
    for (const value of [`••${next}`, next]) {
      await saved(`${INSTANCE}/${key}`, put(served, value));
      expect({ name, value: at(stored("instance", key)) }).toEqual({ name, value });
    }
  }
});

test("the inbox S3 secret: the mask and a blank keep it, a new one replaces it, no key ID clears it", async () => {
  const key = "inbox.s3_secret_key";
  const secret = "synthetic-inbox-secret";
  const body = { ...(await read(INSTANCE)), "inbox.s3_access_key": "AKIASYNTHETIC0000000" };
  // A mask with nothing stored behind it.
  expect((await save(INSTANCE, { ...body, [key]: "••••" })).status).toBe(400);
  expect(stored("instance", key)).toBe("");

  await saved(INSTANCE, { ...body, [key]: secret });
  const served = await read(INSTANCE);
  expect(served[key]).toBe(mask(secret));
  for (const kept of [served[key], "•", ""]) {
    await saved(INSTANCE, { ...served, [key]: kept });
    expect(stored("instance", key)).toBe(secret);
    await saved(`${INSTANCE}/${key}`, kept);
    expect(stored("instance", key)).toBe(secret);
  }
  await saved(INSTANCE, { ...served, [key]: "replaced-inbox-secret" });
  expect(stored("instance", key)).toBe("replaced-inbox-secret");
  await saved(INSTANCE, { ...(await read(INSTANCE)), "inbox.s3_access_key": "" });
  expect(stored("instance", key)).toBe("");
});

test("a project settings read saved back unchanged keeps the captcha secret", async () => {
  const secret = "synthetic-hcaptcha-secret";
  const first = await read(PROJECT);
  await saved(PROJECT, { ...first, "security.captcha": hcaptcha(first, secret) });

  const served = await read(PROJECT);
  expect(served["security.captcha"].hcaptcha.secret).toBe(mask(secret));
  await saved(PROJECT, served);
  expect(stored("project", "security.captcha").hcaptcha.secret).toBe(secret);
  await saved(`${PROJECT}/security.captcha`, served["security.captcha"]);
  expect(stored("project", "security.captcha").hcaptcha.secret).toBe(secret);

  await saved(`${PROJECT}/security.captcha`, hcaptcha(served, "replaced-hcaptcha-secret"));
  expect(stored("project", "security.captcha").hcaptcha.secret).toBe("replaced-hcaptcha-secret");
});

test("a mask with no stored secret behind it is refused, and nothing is written", async () => {
  await storeInstanceSecrets();
  const before = await read(INSTANCE);
  // A copied item has no uuid, so no stored item to keep a password from.
  const copies = {
    smtp: { name: "masked-copy", enabled: false },
    "bounce.mailboxes": {},
    messengers: { name: "masked-copy" },
  };
  for (const [key, change] of Object.entries(copies)) {
    const response = await save(`${INSTANCE}/${key}`, [
      ...before[key],
      { ...before[key][0], ...change, uuid: "" },
    ]);
    expect({ key, status: response.status }).toEqual({ key, status: 400 });
    expect((await readJson<{ message: string }>(response)).message).toContain("mask");
  }
  expect(await read(INSTANCE)).toEqual(before);

  // The same for a single secret that was never set.
  const project = await read(PROJECT);
  const response = await save(`${PROJECT}/security.captcha`, hcaptcha(project, "••••"));
  expect(response.status).toBe(400);
  expect(stored("project", "security.captcha").hcaptcha.secret).toBe("");
});

test("auth none clears a stored password although the mask comes back with it", async () => {
  await storeInstanceSecrets();
  const body = await read(INSTANCE);
  body.smtp[0].auth_protocol = "none";
  body["bounce.mailboxes"][0].auth_protocol = "none";
  await saved(INSTANCE, body);
  expect(stored("instance", "smtp")[0].password).toBeUndefined();
  expect(stored("instance", "bounce.mailboxes")[0].password).toBeUndefined();
});
