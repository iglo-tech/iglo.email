// Production-only: the document is native. Every documented operation runs on the compiled
// executable through real HTTP, and each answer is checked against the document it was served.
import { Database } from "bun:sqlite";
import { createHmac } from "node:crypto";
import { join } from "node:path";
import type { FilterHit, ImportJob } from "@/inbox/types";
import { validate } from "@/test/openapi/schema";
import type { Document, Schema } from "@/test/openapi/schema";
import type { Credentials } from "@/test/contract/types";
import { assertOwnedMailpit, referenceMailpit } from "@/test/perf/runtime-compat/smtp-env";
import { instanceClient } from "@/test/settings/instance-client";
import { startReceiver } from "@/test/webhooks/receiver";
import { asBody } from "@/test/read-body";
import { untilState } from "@/test/wait";
import { routedFetch } from "@/test/contract/settings-split";
import { idleFetch } from "@/test/idle-fetch";

const cookie = (response: Response, name: string) =>
  response.headers
    .getSetCookie()
    .find((item) => item.startsWith(`${name}=`))
    ?.split(";", 1)[0] ?? "";
const check = (condition: unknown, label: string) => {
  if (!condition) {
    throw new Error(`FAIL openapi-${label}`);
  }
};
const pixel = () => {
  const form = new FormData();
  form.append(
    "file",
    new File(
      [
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
          "base64",
        ),
      ],
      "pixel.png",
      { type: "image/png" },
    ),
  );
  return form;
};
const plainForm = () => new URLSearchParams({ body: "plain", content_type: "plain" });
const placeholders = (key: string, id: string): Options => ({
  params: Object.fromEntries(
    [...key.matchAll(/\{(\w+)\}/g)].map(([, name]) => [
      name!,
      name === "id" || name === "step" ? id : "x",
    ]),
  ),
});
const needed = (operation: any) => {
  const query = asBody<Array<{ in: string; name: string; required?: boolean }>>(
    operation.parameters,
  )
    .filter(({ in: at, name, required }) => at === "query" && (required || name === "id"))
    .map(({ name }) => `${name}=${name === "id" ? "999999" : "2020-01-01"}`);
  return query.length ? `?${query.join("&")}` : "";
};
const filled = (key: string) =>
  key
    .split(" ")[1]!
    .replaceAll(/\{(\w+)\}/g, (_, name) => (name === "id" || name === "step" ? "999999" : "x"));

interface Reply {
  status: number;
  body: any;
  text: string;
  type: string;
}
interface Options {
  params?: Record<string, string | number>;
  query?: string;
  body?: unknown;
  /** Sent as is: a form, or text that is not JSON. */
  raw?: BodyInit;
  headers?: Record<string, string>;
  auth?: string | null;
  expect?: number | Array<number>;
}

/** A real password login; the cookies and CSRF header a browser would send. */
async function session(origin: string, admin: { user: string; password: string }) {
  const page = await fetch(`${origin}/_/admin/login`);
  const nonce = /name="nonce"\s+value="([^"]+)"/.exec(await page.text())?.[1] ?? "";
  const login = await fetch(`${origin}/_/admin/login`, {
    method: "POST",
    redirect: "manual",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: cookie(page, "nonce"),
    },
    body: new URLSearchParams({
      username: admin.user,
      password: admin.password,
      nonce,
      next: "/api/profile",
    }),
  });
  const csrf = cookie(login, "csrf");
  return {
    cookie: `${cookie(login, "session")}; ${csrf}`,
    "x-csrf-token": csrf.slice("csrf=".length),
  };
}

const totp = (secret: string) => {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const char of secret) {
    bits += alphabet.indexOf(char).toString(2).padStart(5, "0");
  }
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((part) => Number.parseInt(part, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const mac = createHmac("sha1", key).update(counter).digest();
  const value = mac.readUInt32BE(mac[19]! & 15) & 0x7f_ff_ff_ff;
  return String(value % 1_000_000).padStart(6, "0");
};

export async function runOpenApiContract(target: {
  baseUrl: string;
  credentials: Credentials;
  admin: { user: string; password: string };
  dataDir: string;
}) {
  const sink = referenceMailpit(process.env);
  await assertOwnedMailpit(sink);
  const receiver = startReceiver();
  // A server that refuses every recipient for good, so a send fails without a retry.
  const refusing = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open: (socket) => void socket.write("220 fixture\r\n"),
      data(socket, chunk) {
        for (const line of chunk.toString().split("\r\n").filter(Boolean)) {
          socket.write(/^RCPT/i.test(line) ? "550 5.1.1 refused\r\n" : "250 ok\r\n");
        }
      },
    },
  });
  const basic = `Basic ${btoa(`${target.credentials.user}:${target.credentials.token}`)}`;

  const sendWith =
    (fetcher: (url: string, init: RequestInit) => Promise<Response>) =>
    async (
      method: string,
      path: string,
      { query = "", body, raw, headers = {}, auth = basic }: Options = {},
    ): Promise<Reply> => {
      const response = await idleFetch(20_000, fetcher)(`${target.baseUrl}${path}${query}`, {
        method,
        redirect: "manual",
        headers: {
          ...(auth === null ? {} : { authorization: auth }),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...headers,
        },
        ...(body === undefined
          ? raw === undefined
            ? {}
            : { body: raw }
          : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      const type = response.headers.get("content-type")?.split(";", 1)[0]?.trim() ?? "";
      return {
        status: response.status,
        body: type === "application/json" ? JSON.parse(text) : null,
        text,
        type,
      };
    };
  const send = sendWith((url, init) => fetch(url, init));
  // B139 (D154): the setup's instance keys (SMTP, bounce processing, the private-target block) go to
  // the instance settings with the admin's session; `send` stays the documented project API.
  const configure = sendWith(routedFetch(target));

  /** An API user with these permissions and per-list grants. */
  const credential = async (
    name: string,
    permissions: Array<string>,
    lists: Array<unknown> = [],
  ) => {
    const role = (await send("POST", "/api/roles/users", { body: { name, permissions } })).body
      .data;
    const listRole = (await send("POST", "/api/roles/lists", { body: { name, lists } })).body.data;
    const user = (
      await send("POST", "/api/users", {
        body: {
          username: name,
          type: "api",
          status: "enabled",
          user_role_id: role.id,
          list_role_id: listRole.id,
        },
      })
    ).body.data;
    return `Basic ${btoa(`${name}:${user.password}`)}`;
  };

  const paged = [
    "GET /api/lists",
    "GET /api/subscribers",
    "GET /api/campaigns",
    "GET /api/sequences",
    "GET /api/enrollments",
    "GET /api/sends",
    "GET /api/media",
    "GET /api/bounces",
    "GET /api/webhooks",
  ];
  const seen = new Map<string, Set<number>>();
  /** Components that met a real value: an empty array proves nothing about its items. */
  const checked = new Set<string>();
  let document!: Document;

  /** One operation by its documented path; its answer has to be what the document says. */
  const op = async (key: string, options: Options = {}): Promise<Reply> => {
    const [method, template] = asBody<[string, string]>(key.split(" "));
    const path = template.replaceAll(/\{(\w+)\}/g, (_, name: string) => {
      const value = options.params?.[name];
      check(value !== undefined, `param-${key}-${name}`);
      return encodeURIComponent(String(value));
    });
    const declared = new Set(
      asBody<Array<{ in: string; name: string }>>(operationOf(key).parameters)
        .filter((parameter) => parameter.in === "query")
        .map(({ name }) => name),
    );
    for (const name of new URLSearchParams(options.query).keys()) {
      if (!declared.has(name)) {
        throw new Error(`FAIL openapi-query ${key}: ${name} is undocumented`);
      }
    }
    if (options.body !== undefined) {
      accepted(key, options.body);
    }
    const reply = await send(method, path, options);
    const expected = [options.expect ?? 200].flat();
    if (!expected.includes(reply.status)) {
      throw new Error(`FAIL openapi-${key}: status ${reply.status}: ${reply.text.slice(0, 300)}`);
    }
    conforms(key, reply);
    return reply;
  };

  const operationOf = (key: string) => {
    const [method, template] = asBody<[string, string]>(key.split(" "));
    const operation = document.paths[template]?.[method.toLowerCase()];
    if (!operation) {
      throw new Error(`FAIL openapi-undocumented ${key}`);
    }
    return asBody<Record<string, any>>(operation);
  };

  /** The body an operation is sent has to fit the document too. */
  const accepted = (key: string, body: unknown) => {
    const schema = operationOf(key).requestBody?.content["application/json"]?.schema;
    if (!schema) {
      throw new Error(`FAIL openapi-request ${key}: no JSON body is documented`);
    }
    const problems = validate(document, schema, body, "$", 0, checked);
    if (problems.length) {
      throw new Error(`FAIL openapi-request ${key}: ${problems.slice(0, 8).join("; ")}`);
    }
  };

  const conforms = (key: string, reply: Reply) => {
    const operation = operationOf(key);
    // A failure must be a status the operation names: `default` carries every code, so it cannot
    // show that the failure's own code is one its status can send (B131, D129).
    const named = operation.responses[String(reply.status)];
    const declared = asBody<Record<string, any> | undefined>(
      reply.status >= 400 ? named : (named ?? operation.responses.default),
    );
    if (!declared) {
      throw new Error(`FAIL openapi-status ${key}: ${reply.status} is not documented`);
    }
    const response = asBody<Record<string, any>>(
      declared.$ref
        ? document.components.responses[asBody<string>(declared.$ref).split("/").pop()!]
        : declared,
    );
    const content = asBody<Record<string, { schema?: Schema }> | undefined>(response.content);
    if (!content) {
      if (reply.text !== "") {
        throw new Error(`FAIL openapi-body ${key}: documented as empty`);
      }
    } else {
      const media = content[reply.type];
      if (!media) {
        throw new Error(
          `FAIL openapi-type ${key} ${reply.status}: ${reply.type} is not documented`,
        );
      }
      if (reply.type === "application/json") {
        const problems = validate(document, media.schema ?? {}, reply.body, "$", 0, checked);
        if (problems.length) {
          throw new Error(
            `FAIL openapi-schema ${key} ${reply.status}: ${problems.slice(0, 8).join("; ")}`,
          );
        }
      }
    }
    // Every JSON failure is also the error envelope, which the operations' default response
    // documents (B131, D129): a status names its own copy of it, so the envelope is checked here.
    if (reply.status >= 400 && reply.type === "application/json") {
      const problems = validate(
        document,
        { $ref: "#/components/schemas/Error" },
        reply.body,
        "$",
        0,
        checked,
      );
      if (problems.length) {
        throw new Error(
          `FAIL openapi-envelope ${key} ${reply.status}: ${problems.slice(0, 8).join("; ")}`,
        );
      }
    }
    if (!seen.has(key)) {
      seen.set(key, new Set());
    }
    seen.get(key)!.add(reply.status);
  };

  try {
    // Mail reaches the sink, and tracked links and bounces are on.
    const settings = (await configure("GET", "/api/settings")).body.data;
    check(
      (
        await configure("PUT", "/api/settings/smtp", {
          body: [
            {
              ...settings.smtp[0],
              enabled: true,
              host: sink.host,
              port: sink.port,
              auth_protocol: "none",
              username: "",
              password: "",
              tls_type: "none",
              email_headers: [],
            },
          ],
        })
      ).status === 200,
      "smtp-settings",
    );
    await send("PUT", "/api/settings/app.from_email", {
      body: ["Fixture <noreply@fixture.test>"],
    });
    await configure("PUT", "/api/settings/bounce.enabled", { body: true });
    await configure("PUT", "/api/settings/bounce.webhooks_enabled", { body: true });
    // The receiver is on loopback, which the default refuses (D122): this operator turns the block off.
    await configure("PUT", "/api/settings/webhooks.block_private_addresses", { body: false });
    await send("PUT", "/api/settings/privacy.individual_tracking", {
      body: true,
    });

    document = asBody<Document>((await send("GET", "/api/openapi.json")).body);
    await op("GET /api/openapi.json");
    await op("GET /health", { auth: null });

    await op("GET /api/health");
    // Nothing to show yet: a new installation, and a role that sees no list.
    for (const key of paged) {
      await op(key);
    }
    await op("GET /api/dashboard/campaigns");
    await op("GET /api/dashboard/charts");
    await op("GET /api/dashboard/counts");
    await op("GET /api/public/lists", { auth: null });
    await op("GET /api/public/archive", { auth: null });
    await op("GET /api/lists", { query: "?minimal=true" });
    await op("GET /api/lists", {
      query: "?minimal=true",
      auth: await credential("blind", ["subscribers:get"]),
    });
    await op("GET /api/profile");
    await op("PUT /api/profile", { body: { name: "OpenAPI contract" } });

    // Users and roles.
    const userRole = await op("POST /api/roles/users", {
      body: { name: "contract role", permissions: ["lists:get_all"] },
    });
    await op("PUT /api/roles/users/{id}", {
      params: { id: userRole.body.data.id },
      body: {
        name: "contract role 2",
        permissions: ["lists:get_all", "subscribers:get"],
      },
    });
    await op("GET /api/roles/users");
    const listRole = await op("POST /api/roles/lists", {
      body: { name: "contract list role", lists: [] },
    });
    await op("PUT /api/roles/lists/{id}", {
      params: { id: listRole.body.data.id },
      body: { name: "contract list role 2", lists: [] },
    });
    await op("GET /api/roles/lists");
    const human = await op("POST /api/users", {
      body: {
        username: "contract-human",
        email: "human@fixture.test",
        name: "Human",
        type: "user",
        status: "enabled",
        password: "contract-human-password",
        password_login: true,
        user_role_id: userRole.body.data.id,
        list_role_id: listRole.body.data.id,
      },
    });
    const apiUser = await op("POST /api/users", {
      body: {
        username: "contract-api",
        type: "api",
        status: "enabled",
        user_role_id: userRole.body.data.id,
      },
    });
    await op("GET /api/users");
    await op("GET /api/users/{id}", { params: { id: human.body.data.id } });
    await op("GET /api/users/{id}", { params: { id: apiUser.body.data.id } });
    await op("PUT /api/users/{id}", {
      params: { id: human.body.data.id },
      body: {
        username: "contract-human",
        email: "human@fixture.test",
        name: "Human 2",
        type: "user",
        status: "enabled",
        password_login: true,
        user_role_id: userRole.body.data.id,
      },
    });
    await op("DELETE /api/users/{id}", {
      params: { id: apiUser.body.data.id },
    });
    await op("DELETE /api/users", { query: `?id=${human.body.data.id}` });
    await op("DELETE /api/roles/{id}", {
      params: { id: listRole.body.data.id },
    });

    // Lists.
    const list = (
      await op("POST /api/lists", {
        body: {
          name: "contract",
          type: "public",
          optin: "single",
          tags: ["one"],
          description: "d",
        },
      })
    ).body.data;
    const doomed = (
      await op("POST /api/lists", {
        body: { name: "doomed", type: "private", optin: "double" },
      })
    ).body.data;
    await op("GET /api/lists");
    await op("GET /api/lists", { query: "?per_page=all&minimal=true" });
    await op("GET /api/lists/{id}", { params: { id: list.id } });
    await op("PUT /api/lists/{id}", {
      params: { id: doomed.id },
      body: { name: "doomed 2" },
    });
    await op("DELETE /api/lists/{id}", { params: { id: doomed.id } });
    const doomed2 = (
      await op("POST /api/lists", {
        body: { name: "doomed", type: "private", optin: "single" },
      })
    ).body.data;
    await op("DELETE /api/lists", { query: `?id=${doomed2.id}` });

    const scoped = (
      await op("POST /api/roles/lists", {
        body: {
          name: "scoped",
          lists: [{ id: list.id, permissions: ["list:get", "list:manage"] }],
        },
      })
    ).body.data;
    await op("GET /api/roles/lists");
    await op("DELETE /api/roles/{id}", { params: { id: scoped.id } });

    // Subscribers.
    const subscriber = (
      await op("POST /api/subscribers", {
        body: {
          email: "one@fixture.test",
          name: "One",
          status: "enabled",
          lists: [list.id],
          attribs: { plan: "a" },
          preconfirm_subscriptions: true,
        },
      })
    ).body.data;
    const other = (
      await op("POST /api/subscribers", {
        body: {
          email: "two@fixture.test",
          name: "Two",
          status: "enabled",
          lists: [list.id],
        },
      })
    ).body.data;
    // A duplicate address answers 409 in the documented envelope (B131, D129).
    await op("POST /api/subscribers", {
      body: { email: "two@fixture.test", name: "Again", status: "enabled" },
      expect: 409,
    });
    const external = (
      await op("POST /api/subscribers", {
        body: {
          email: "three@fixture.test",
          name: "Three",
          status: "enabled",
          external_id: "ext-3",
        },
      })
    ).body.data;
    await op("GET /api/subscribers");
    await op("GET /api/subscribers", {
      query: `?per_page=all&list_id=${list.id}`,
    });
    await op("GET /api/subscribers/{id}", { params: { id: subscriber.id } });
    // A membership outside the caller's lists is masked, and a list made without tags has none.
    const bare = (
      await op("POST /api/lists", {
        body: { name: "bare", type: "public", optin: "single" },
      })
    ).body.data;
    const shared = (
      await op("POST /api/subscribers", {
        body: {
          email: "shared@fixture.test",
          name: "Shared",
          status: "enabled",
          lists: [list.id, bare.id],
          preconfirm_subscriptions: true,
        },
      })
    ).body.data;
    const narrow = await credential(
      "narrow",
      ["subscribers:get"],
      [{ id: list.id, permissions: ["list:get"] }],
    );
    const maskedReply = await op("GET /api/subscribers/{id}", {
      params: { id: shared.id },
      auth: narrow,
    });
    const masked = asBody<{ lists: Array<{ id: number; restricted?: boolean; name?: string }> }>(
      maskedReply.body.data,
    ).lists.find(({ id }) => id === bare.id);
    check(masked?.restricted === true && masked?.name === "*Unknown", "subscriber-masked-list");
    await op("GET /api/subscribers", {
      query: `?list_id=${list.id}`,
      auth: narrow,
    });
    await op("GET /api/subscribers/{id}", { params: { id: shared.id } });
    await op("PUT /api/subscribers/{id}", {
      params: { id: other.id },
      body: {
        email: other.email,
        name: "Two b",
        status: "enabled",
        lists: [list.id],
      },
    });
    await op("PATCH /api/subscribers/{id}", {
      params: { id: other.id },
      body: { name: "Two c" },
    });
    await op("GET /api/subscribers/external/{external_id}", {
      params: { external_id: "ext-3" },
    });
    await op("GET /api/subscribers/external", { query: "?external_id=ext-3" });
    await op("PUT /api/subscribers/external/{external_id}", {
      params: { external_id: "ext-3" },
      body: { email: external.email, name: "Three b", status: "enabled" },
    });
    await op("PUT /api/subscribers/external", {
      query: "?external_id=ext-3",
      body: { email: external.email, name: "Three c", status: "enabled" },
    });
    await op("GET /api/subscribers/export", { query: `?list_id=${list.id}` });
    const selected = await op("GET /api/subscribers/export", {
      query: `?id=${subscriber.id}&id=${other.id}`,
    });
    check(
      selected.text.includes(subscriber.uuid) &&
        selected.text.includes(other.uuid) &&
        !selected.text.includes(external.uuid),
      "export-by-id",
    );
    await op("PUT /api/subscribers/lists", {
      body: {
        ids: [other.id],
        action: "add",
        target_list_ids: [list.id],
        status: "confirmed",
      },
    });
    await op("PUT /api/subscribers/lists/{id}", {
      params: { id: other.id },
      body: { action: "add", target_list_ids: [list.id], status: "confirmed" },
    });
    await op("PUT /api/subscribers/query/lists", {
      body: {
        query: "subscribers.id = 0",
        action: "add",
        target_list_ids: [list.id],
        status: "confirmed",
      },
    });
    await op("PUT /api/subscribers/query/blocklist", {
      body: { query: "subscribers.id = 0" },
    });
    await op("POST /api/subscribers/query/delete", {
      body: { query: "subscribers.id = 0" },
    });
    await op("POST /api/subscribers/{id}/optin", {
      params: { id: subscriber.id },
    });

    // Templates.
    const txTemplate = (
      await op("POST /api/templates", {
        body: {
          name: "tx",
          type: "tx",
          subject: "Hello {{ subscriber.name }}",
          body: '<p><a href="{{ "https://example.test/t" | track_link }}">x</a></p>',
        },
      })
    ).body.data;
    const campaignTemplate = (
      await op("POST /api/templates", {
        body: {
          name: "campaign",
          type: "campaign",
          body: "<html>{{ content | raw }}</html>",
        },
      })
    ).body.data;
    await op("GET /api/templates");
    await op("GET /api/templates", { query: "?no_body=true" });
    await op("GET /api/templates/{id}", {
      params: { id: campaignTemplate.id },
    });
    await op("GET /api/templates/{id}/preview", {
      params: { id: campaignTemplate.id },
    });
    await op("POST /api/templates/preview", {
      raw: new URLSearchParams({
        template_type: "campaign",
        body: "<html>{{ content | raw }}</html>",
      }),
    });
    await op("PUT /api/templates/{id}", {
      params: { id: campaignTemplate.id },
      body: {
        name: "campaign 2",
        type: "campaign",
        body: "<html>{{ content | raw }}</html>",
      },
    });
    await op("PUT /api/templates/{id}/default", {
      params: { id: campaignTemplate.id },
    });

    // Transactional sends, sends and subscriber activity.
    const tx = await op("POST /api/tx", {
      body: {
        subscriber_email: subscriber.email,
        template_id: txTemplate.id,
        data: { a: 1 },
        content_type: "html",
      },
    });
    await op("GET /api/sends");
    const send0 = tx.body.data.sends[0];
    await op("GET /api/sends/{id}", { params: { id: send0.id } });
    await op("GET /api/subscribers/{id}/sends", {
      params: { id: subscriber.id },
    });

    // A failed send, which is what a resend takes.
    const smtpAt = (port: number) => ({
      body: [
        {
          ...settings.smtp[0],
          enabled: true,
          host: sink.host,
          port,
          auth_protocol: "none",
          username: "",
          password: "",
          tls_type: "none",
          email_headers: [],
        },
      ],
    });
    await configure("PUT", "/api/settings/smtp", smtpAt(refusing.port));
    const failing = await op("POST /api/tx", {
      body: {
        subscriber_email: subscriber.email,
        template_id: txTemplate.id,
        async: true,
      },
    });
    const failedId = failing.body.data.sends[0].id;
    let sendStatus = "";
    await untilState(
      async () =>
        (sendStatus = (await send("GET", `/api/sends/${failedId}`)).body.data.status) === "failed",
      { label: "failed-send-wait", progress: () => sendStatus, stallMs: 10_000 },
    );
    // B192c (D208): the inbox. Only the instance adds a mailbox.
    // While the inbox is off its routes are not there.
    const whileOff = await send("GET", "/api/inbox/mailboxes");
    check(whileOff.status === 404, `inbox-off ${whileOff.status}`);
    await configure("PUT", "/api/settings/inbox.enabled", { body: true });
    const instance = await instanceClient(target.baseUrl, target.admin);
    const registry = "/api/instance/domain-mappings";
    const snapshot = await instance.call(registry);
    check(snapshot.status === 200, "legacy-registry");
    const { data } = asBody<{ data: { staged: boolean; revision: number } }>(await snapshot.json());
    check(data.staged && !document.paths["/api/inbox/scope"], "legacy-inbox-mode");
    const refusedMapping = await instance.call(registry, "PUT", {
      revision: data.revision,
      mappings: [{ domain: "inbox.example.test", project_id: null }],
    });
    check(refusedMapping.status === 409, "legacy-read-only-mappings");
    await refusedMapping.text();
    const added = await instance.call("/api/instance/inbox/projects/main/mailboxes", "POST", {
      address: "team@inbox.example.test",
      display_name: "Team",
      aliases: [{ address: "sales@inbox.example.test", display_name: "Sales" }],
    });
    check(added.status === 200, `inbox-mailbox ${added.status}`);
    const box = asBody<{ data: { uuid: string } }>(await added.json()).data.uuid;
    await op("POST /api/inbox/mailboxes", {
      body: { address: "own@inbox.example.test" },
      expect: 403,
    });
    await op("GET /api/inbox/mailboxes");
    const eml = {
      query: `?mailbox=${box}&direction=inbound&folder=archive&read=true&starred=false`,
      headers: { "content-type": "message/rfc822" },
      raw: "From: sender@example.test\r\nSubject: History\r\n\r\nArchived letter",
    };
    const imported = await op("POST /api/inbox/import/eml", eml);
    check(imported.body.data.duplicate === false, "eml-first-copy");
    const replay = await op("POST /api/inbox/import/eml", eml);
    check(
      replay.body.data.duplicate && replay.body.data.message === imported.body.data.message,
      "eml-retry",
    );
    const privateTargets = "/api/settings/webhooks.block_private_addresses";
    check(
      (await configure("PUT", privateTargets, { body: true })).status === 200,
      "imap-enable-block",
    );
    const imapPassword = "fixture-only-imap-password";
    const importOp = async <T = ImportJob>(key: string, options: Options = {}) => {
      const reply = await op(key, options);
      check(!reply.text.includes(imapPassword), "imap-password-disclosed");
      return asBody<T>(reply.body.data);
    };
    const job = await importOp("POST /api/inbox/import/imap", {
      body: {
        mailbox: box,
        host: "127.0.0.1",
        username: "fixture@example.test",
        password: imapPassword,
      },
    });
    const jobOptions = { params: { uuid: job.uuid } };
    let imapStatus = job.status;
    await untilState(
      async () => {
        const current = await importOp("GET /api/inbox/import/jobs/{uuid}", jobOptions);
        imapStatus = current.status;
        if (imapStatus === "running") {
          return false;
        }
        check(
          imapStatus === "failed" && current.error === "IMAP address refused",
          "imap-private-target",
        );
        return true;
      },
      { label: "imap-refusal", progress: () => imapStatus, stallMs: 10_000 },
    );
    const history = await importOp<Array<ImportJob>>("GET /api/inbox/import/jobs");
    check(history[0]?.uuid === job.uuid, "imap-job-history");
    const stopped = await importOp("DELETE /api/inbox/import/jobs/{uuid}", jobOptions);
    check(stopped.uuid === job.uuid && stopped.status === "failed", "imap-terminal-job");
    check(
      (await configure("PUT", privateTargets, { body: false })).status === 200,
      "imap-restore-receiver",
    );
    await op("PUT /api/inbox/mailboxes/{uuid}", {
      params: { uuid: box },
      body: { display_name: "The team", signature_html: "<p>Team</p>", is_default: true },
    });
    const fields = {
      mailbox: box,
      from: "sales@inbox.example.test",
      to: [{ name: "Ana", address: "ana@inbox.example.net" }],
      cc: [],
      bcc: [],
      subject: "Contract",
      html: "<p>Hello</p>",
    };
    const refusedDraft = (await op("POST /api/inbox/drafts", { body: fields })).body.data;
    const note = new FormData();
    note.append("file", new File(["note"], "note.txt", { type: "text/plain" }));
    const file = (
      await op("PUT /api/inbox/drafts/{uuid}/attachments/{attachment}", {
        params: { uuid: refusedDraft.uuid, attachment: crypto.randomUUID() },
        raw: note,
      })
    ).body.data;
    const repeated = await op("PUT /api/inbox/drafts/{uuid}/attachments/{attachment}", {
      params: { uuid: refusedDraft.uuid, attachment: file.uuid },
      raw: note,
    });
    if (repeated.body.data.uuid !== file.uuid) {
      throw new Error("A repeated upload answered another attachment");
    }
    await op("GET /api/inbox/attachments/{uuid}", { params: { uuid: file.uuid } });
    await op("DELETE /api/inbox/drafts/{uuid}/attachments/{attachment}", {
      params: { uuid: refusedDraft.uuid, attachment: file.uuid },
      expect: 204,
    });
    await op("PUT /api/inbox/drafts/{uuid}/attachments/{attachment}", {
      params: { uuid: refusedDraft.uuid, attachment: file.uuid },
      raw: note,
      expect: 409,
    });
    const saved = (
      await op("PUT /api/inbox/drafts/{uuid}", {
        params: { uuid: refusedDraft.uuid },
        body: { ...fields, revision: refusedDraft.revision },
      })
    ).body.data;
    await op("PUT /api/inbox/drafts/{uuid}", {
      params: { uuid: refusedDraft.uuid },
      body: { ...fields, revision: refusedDraft.revision },
      expect: 409,
    });
    await op("GET /api/inbox/drafts/{uuid}", { params: { uuid: refusedDraft.uuid } });
    await op("GET /api/inbox/threads", { query: "?view=drafts&limit=1" });
    const sendDraft = (draft: { uuid: string; revision: number }) =>
      op("POST /api/inbox/drafts/{uuid}/send", {
        params: { uuid: draft.uuid },
        body: { revision: draft.revision, attachments: [] },
      });
    // A client that lost its draft asks what became of it with revision 0, which no draft has.
    const ask = async (uuid: string, expect: number) =>
      asBody<{ data?: { status: string; sent_revision: number } }>(
        (
          await op("POST /api/inbox/drafts/{uuid}/send", {
            params: { uuid },
            body: { revision: 0, attachments: [] },
            expect,
          })
        ).body,
      ).data;
    await ask(saved.uuid, 409);
    const unsent = await op("GET /api/inbox/drafts/{uuid}", { params: { uuid: saved.uuid } });
    check(unsent.body.data.revision === saved.revision, "inbox-asked-not-sent");
    check((await sendDraft(saved)).body.data.status === "failed", "inbox-refused");
    const became = await ask(saved.uuid, 200);
    check(
      became?.status === "failed" && became.sent_revision === saved.revision,
      "inbox-asked-after",
    );
    const again = (
      await op("POST /api/inbox/messages/{uuid}/resend", { params: { uuid: refusedDraft.uuid } })
    ).body.data;
    await configure("PUT", "/api/settings/smtp", smtpAt(sink.port));
    const sent = (await sendDraft(again)).body.data;
    check(sent.status === "sent", "inbox-sent");
    await op("GET /api/inbox/threads/{uuid}", { params: { uuid: sent.thread_uuid } });
    const sentPage = await op("GET /api/inbox/threads", {
      query: `?view=sent&q=subject:contract&mailbox=${box}&identity=${fields.from}`,
    });
    check(sentPage.body.data.threads[0]?.uuid === sent.thread_uuid, "inbox-sent-identity");
    await op("GET /api/inbox/threads", { query: "?identity=@inbox.example.test", expect: 400 });
    for (const [part, query] of [
      ["document", "?images=1"],
      ["quote", ""],
      ["raw", ""],
    ] as const) {
      await op(`GET /api/inbox/messages/{uuid}/${part}`, { params: { uuid: sent.uuid }, query });
    }
    await op("GET /api/inbox/messages/{uuid}/links", { params: { uuid: sent.uuid } });
    await op("GET /api/inbox/contacts", { query: "?q=ana&limit=5" });
    const unused = (await op("POST /api/inbox/drafts", { body: { ...fields, uuid: null } })).body
      .data;
    for (const [revision, expect] of [
      [unused.revision + 1, 409],
      [unused.revision, 204],
    ] as const) {
      await op("DELETE /api/inbox/drafts/{uuid}", {
        params: { uuid: unused.uuid },
        body: { revision, attachments: [] },
        expect,
      });
    }
    // Sender actions and the retroactive sweep (#400, #403, #404, #405).
    await op("POST /api/inbox/import/eml", {
      ...eml,
      raw: "From: PayPal Support <billing@lookalike.example.test>\r\nSubject: Account notice\r\n\r\nPay now",
    });
    await op("POST /api/inbox/retro-sweep/preview", { body: {} });
    const sweep = asBody<{
      hits: Array<{ thread_uuid: string; rule_ids: Array<string> }>;
      skipped_rules: Array<unknown>;
    }>(
      (
        await op("POST /api/inbox/retro-sweep/preview", {
          body: { rules: ["brand-impersonation", "bulk-archive"] },
        })
      ).body.data,
    );
    const [hit] = sweep.hits;
    if (!hit || sweep.hits.length > 1 || hit.rule_ids.join() !== "brand-impersonation") {
      throw new Error("FAIL openapi-inbox-sweep-hit");
    }
    check(sweep.skipped_rules.length > 0, "inbox-sweep-skipped-rules");
    const applied = await op("POST /api/inbox/retro-sweep/apply", {
      body: { threads: [hit.thread_uuid], rules: ["brand-impersonation"] },
    });
    check(applied.body.data.moved === 1, "inbox-sweep-applied");
    const person = { mailbox: box, address: "sender@example.test" };
    const trusted = await op("POST /api/inbox/contacts/trust", {
      body: { ...person, name: "Sender", trusted: true },
    });
    check(trusted.body.data.tier === "trusted", "inbox-sender-trusted");
    await op("POST /api/inbox/contacts/trust", { body: { ...person, trusted: false } });
    await op("GET /api/inbox/contacts/trust", {
      query: `?mailbox=${box}&address=${person.address}`,
    });
    const reported = { kind: "address", value: person.address, mailbox: box };
    const counted = await op("POST /api/inbox/threads/report-spam-sender", {
      body: { ...reported, preview: true },
    });
    check(counted.body.data.threads === 1, "inbox-report-sender-count");
    const moved = await op("POST /api/inbox/threads/report-spam-sender", { body: reported });
    check(moved.body.data.moved === 1, "inbox-report-sender-moved");
    const samples = (await op("GET /api/inbox/spam-samples")).body.data;
    check(samples.length > 0, "inbox-spam-samples");
    await op("DELETE /api/inbox/spam-samples/{id}", {
      params: { id: samples[0].id },
      expect: 204,
    });
    await op("PATCH /api/inbox/threads", {
      body: { uuids: [sent.thread_uuid], read: true, starred: false, folder: "trash" },
    });
    await op("DELETE /api/inbox/threads", { body: { uuids: [sent.thread_uuid] } });
    await op("DELETE /api/inbox/mailboxes/{uuid}", {
      params: { uuid: box },
      query: "?delete_mail=true",
      expect: 204,
    });
    await op("POST /api/sends/{id}/resend", { params: { id: failedId } });

    // Events.
    const event = await op("POST /api/subscriber-events", {
      body: {
        subscriber: { email: subscriber.email },
        name: "order_paid",
        data: { price: 1 },
        idempotency_key: "c:1",
      },
    });
    await op("POST /api/subscriber-events/batch", {
      body: {
        events: [
          {
            subscriber: { email: subscriber.email },
            name: "order_paid",
            data: {},
            idempotency_key: "c:2",
          },
        ],
      },
    });
    check(event.body.data, "event");
    await op("GET /api/subscribers/{id}/subscriber-events", {
      params: { id: subscriber.id },
    });

    // Sequences and enrollments.
    const definition = {
      name: "contract",
      status: "active",
      trigger: { event: "signup", where: { "data.plan": "a" } },
      exit_on: ["canceled"],
      reentry: "after_exit",
      list_id: list.id,
      steps: [
        { wait: "PT1H", kind: "transactional", template_id: txTemplate.id },
        {
          wait: "P3D",
          kind: "marketing",
          template_id: txTemplate.id,
          condition: { not: { event: "done", since: "trigger" } },
          // Named aggregates are part of the step schema; a stored value makes the check see them.
          aggregates: { done: { event: "done", since: "trigger" } },
        },
      ],
    };
    const sequence = (await op("POST /api/sequences", { body: definition })).body.data;
    const started = await op("POST /api/subscriber-events", {
      body: {
        subscriber: { email: subscriber.email },
        name: "signup",
        data: { plan: "a" },
      },
    });
    check(started.body.data.enrollments.started.length === 1, "event-started");
    const triggered = started.body.data.enrollments.started[0];
    await op("GET /api/enrollments/{id}/timeline", {
      params: { id: triggered.id },
    });
    const ended = await op("POST /api/subscriber-events", {
      body: { subscriber: { email: subscriber.email }, name: "canceled" },
    });
    check(ended.body.data.enrollments.ended.length === 1, "event-ended");
    // A blocklisted person's start is refused and named, in the event's answer and in their events
    // list (B116, D131). The person is new, so no other check sees them.
    const refusedPerson = (
      await op("POST /api/subscribers", {
        body: { email: "refused@fixture.test", name: "Refused", status: "enabled" },
      })
    ).body.data;
    await op("PUT /api/subscribers/{id}/blocklist", { params: { id: refusedPerson.id } });
    const refused = await op("POST /api/subscriber-events", {
      body: { subscriber: { email: "refused@fixture.test" }, name: "signup", data: { plan: "a" } },
    });
    check(
      refused.body.data.enrollments.started.length === 0 &&
        refused.body.data.enrollments.skipped.length === 1 &&
        refused.body.data.enrollments.skipped[0].reason === "subscriber_blocklisted",
      "event-skipped",
    );
    await op("GET /api/subscribers/{id}/subscriber-events", { params: { id: refusedPerson.id } });
    await op("GET /api/enrollments/{id}/timeline", {
      params: { id: triggered.id },
    });
    await op("POST /api/subscriber-events/batch", {
      body: { events: [{ subscriber: { email: subscriber.email }, name: "" }] },
    });
    await op("GET /api/sequences");
    await op("GET /api/sequences/{id}", { params: { id: sequence.id } });
    await op("PUT /api/sequences/{id}", {
      params: { id: sequence.id },
      body: { ...definition, name: "contract 2" },
    });
    await op("PUT /api/sequences/{id}/status", {
      params: { id: sequence.id },
      body: { status: "paused" },
    });
    await op("PUT /api/sequences/{id}/status", {
      params: { id: sequence.id },
      body: { status: "active" },
    });
    await op("GET /api/sequences/counts", { query: `?id=${sequence.id}` });
    const enrollment = (
      await op("POST /api/enrollments", {
        body: { sequence_id: sequence.id, subscriber_id: subscriber.id },
      })
    ).body.data;
    await op("GET /api/enrollments");
    await op("GET /api/enrollments/{id}", { params: { id: enrollment.id } });
    await op("GET /api/enrollments/{id}/timeline", {
      params: { id: enrollment.id },
    });
    await op("DELETE /api/enrollments/{id}", { params: { id: enrollment.id } });
    // An editor sends the IDs back: a step without one would be replaced, not updated.
    const stored = (await op("GET /api/sequences/{id}", { params: { id: sequence.id } })).body.data;
    await op("POST /api/conditions/validate", {
      body: { condition: null, field: "condition" },
    });
    await op("POST /api/sequences/{id}/steps/{step}/reschedule", {
      params: { id: sequence.id, step: stored.steps[0].id },
    });
    // The preview and the test take a sample of the subscriber, trigger and aggregates (StepSample).
    const sample = {
      subscriber: { name: "Sample", email: "sample@fixture.test", external_id: "s-1", attribs: {} },
      trigger: { name: "signup", data: { plan: "a" }, occurred_at: "2026-01-01T00:00:00Z" },
      aggregates: {},
    };
    await op("POST /api/sequences/{id}/steps/{step}/preview", {
      params: { id: sequence.id, step: stored.steps[0].id },
      body: { sample },
    });
    await op("POST /api/sequences/{id}/steps/{step}/test", {
      params: { id: sequence.id, step: stored.steps[0].id },
      body: { emails: ["sample@fixture.test"], sample },
    });
    const kept = (
      await op("PUT /api/sequences/{id}", {
        params: { id: sequence.id },
        body: {
          ...definition,
          steps: asBody<Array<Record<string, unknown>>>(stored.steps).map(
            ({ id, wait, kind, template_id }) => ({
              id,
              wait,
              kind,
              template_id,
            }),
          ),
        },
      })
    ).body.data;
    const keptSteps = asBody<{ steps: Array<{ id: number }> }>(kept).steps;
    check(
      keptSteps.every(
        ({ id }, index) => id === asBody<Array<{ id: number }>>(stored.steps)[index]!.id,
      ),
      "sequence-step-ids",
    );
    const forced = (
      await op("POST /api/enrollments", {
        body: {
          sequence_id: sequence.id,
          subscriber_id: subscriber.id,
          force: true,
        },
      })
    ).body.data;
    await op("POST /api/enrollments", {
      body: {
        sequence_id: sequence.id,
        subscriber_id: subscriber.id,
        force: true,
      },
    });
    await op("GET /api/enrollments/{id}", { params: { id: forced.id } });
    // A step outlives its template, and then has none.
    const passing = (
      await op("POST /api/templates", {
        body: { name: "passing", type: "tx", subject: "x", body: "<p>x</p>" },
      })
    ).body.data;
    const orphan = (
      await op("POST /api/sequences", {
        body: {
          name: "orphan",
          status: "draft",
          trigger: { event: "orphan" },
          reentry: "never",
          list_id: list.id,
          steps: [{ wait: "PT1H", kind: "transactional", template_id: passing.id }],
        },
      })
    ).body.data;
    await op("DELETE /api/templates/{id}", { params: { id: passing.id } });
    check(
      (await op("GET /api/sequences/{id}", { params: { id: orphan.id } })).body.data.steps[0]
        .template_id === null,
      "sequence-step-without-template",
    );
    const immediate = (
      await op("POST /api/sequences", {
        body: {
          name: "immediate",
          status: "active",
          trigger: { event: "now" },
          reentry: "never",
          list_id: list.id,
          steps: [
            { wait: "PT0S", kind: "transactional", template_id: txTemplate.id },
            { wait: "P30D", kind: "transactional", template_id: txTemplate.id },
          ],
        },
      })
    ).body.data;
    const running = (
      await op("POST /api/enrollments", {
        body: { sequence_id: immediate.id, subscriber_id: subscriber.id },
      })
    ).body.data;
    let entries = 0;
    await untilState(
      async () => {
        const timeline = await send("GET", `/api/enrollments/${running.id}/timeline`);
        const { entries: rows } = asBody<{ entries: Array<{ type: string }> }>(timeline.body.data);
        entries = rows.length;
        return rows.some(({ type }) => type === "step");
      },
      { label: "sequence-step-wait", progress: () => String(entries), stallMs: 10_000 },
    );
    await op("GET /api/enrollments/{id}/timeline", {
      params: { id: running.id },
    });
    await op("GET /api/sequences/counts", { query: `?id=${immediate.id}` });
    await op("GET /api/subscribers/{id}/enrollments", {
      params: { id: subscriber.id },
    });
    await op("GET /api/sends/analytics", {
      query: "?from=2020-01-01&to=2099-01-01",
    });
    await op("GET /api/sends/analytics", {
      query: "?from=2020-01-01&to=2099-01-01&group_by=step",
    });
    const empty = (
      await op("POST /api/sequences", {
        body: {
          name: "empty",
          status: "draft",
          trigger: { event: "x" },
          reentry: "never",
          list_id: list.id,
          steps: [],
        },
      })
    ).body.data;
    await op("DELETE /api/sequences/{id}", { params: { id: empty.id } });

    // Campaigns.
    const attachment = (await op("POST /api/media", { raw: pixel() })).body.data;
    const campaign = (
      await op("POST /api/campaigns", {
        body: {
          name: "contract",
          subject: "Hi",
          lists: [list.id],
          content_type: "richtext",
          body: '<p><a href="{{ "https://example.test/c" | track_link }}">b</a></p>',
          template_id: campaignTemplate.id,
          tags: ["a"],
        },
      })
    ).body.data;
    await op("GET /api/campaigns");
    await op("GET /api/campaigns", { query: "?no_body=true" });
    await op("GET /api/campaigns/{id}", { params: { id: campaign.id } });
    // Nothing was skipped: the list is empty, and its page is answered against the document (B116).
    check(
      (await op("GET /api/campaigns/{id}/skipped", { params: { id: campaign.id } })).body.data
        .total === 0,
      "campaign-skipped-empty",
    );
    await op("GET /api/campaigns/{id}/preview", {
      params: { id: campaign.id },
    });
    await op("POST /api/campaigns/{id}/preview", {
      params: { id: campaign.id },
      raw: new URLSearchParams({
        body: "<p>x</p>",
        content_type: "richtext",
        template_id: String(campaignTemplate.id),
      }),
    });
    await op("POST /api/campaigns/{id}/text", {
      params: { id: campaign.id },
      raw: new URLSearchParams({ body: "<p>x</p>" }),
    });
    await op("POST /api/campaigns/{id}/preview/archive", {
      params: { id: campaign.id },
      raw: new URLSearchParams({
        template_id: String(campaignTemplate.id),
        archive_meta: "{}",
      }),
    });
    await op("POST /api/campaigns/{id}/content", {
      params: { id: campaign.id },
      body: {
        body: "# t",
        from: "markdown",
        to: "html",
        content_type: "markdown",
      },
    });
    // A plain campaign previews as text, stored or posted; its archive page is still HTML.
    const plain = (
      await op("POST /api/campaigns", {
        body: {
          name: "plain",
          subject: "Plain",
          lists: [list.id],
          content_type: "plain",
          body: "plain {{ subscriber.name }}",
          template_id: campaignTemplate.id,
        },
      })
    ).body.data;
    check(
      (
        await op("GET /api/campaigns/{id}/preview", {
          params: { id: plain.id },
        })
      ).type === "text/plain",
      "plain-preview",
    );
    check(
      (
        await op("POST /api/campaigns/{id}/preview", {
          params: { id: plain.id },
          raw: plainForm(),
        })
      ).type === "text/plain",
      "plain-posted-preview",
    );
    await op("POST /api/campaigns/{id}/text", {
      params: { id: plain.id },
      raw: plainForm(),
    });
    check(
      (
        await op("POST /api/campaigns/{id}/preview/archive", {
          params: { id: plain.id },
          raw: new URLSearchParams({
            template_id: String(campaignTemplate.id),
            archive_meta: "{}",
          }),
        })
      ).type === "text/html",
      "plain-archive-preview",
    );
    await op("POST /api/campaigns/{id}/test", {
      params: { id: campaign.id },
      body: {
        name: "t",
        subject: "t",
        lists: [list.id],
        messenger: "email",
        content_type: "richtext",
        template_id: campaignTemplate.id,
        body: "<p>x</p>",
        subscribers: [subscriber.email],
      },
    });
    await op("PUT /api/campaigns/{id}", {
      params: { id: campaign.id },
      body: {
        name: "contract 2",
        subject: "Hi",
        lists: [list.id],
        media: [attachment.id],
      },
    });
    await op("PUT /api/campaigns/{id}/archive", {
      params: { id: campaign.id },
      body: {
        archive: true,
        archive_template_id: campaignTemplate.id,
        archive_slug: "contract",
        archive_meta: {},
      },
    });
    await op("PUT /api/campaigns/{id}/status", {
      params: { id: campaign.id },
      body: { status: "running" },
    });
    await op("GET /api/campaigns/running/stats");
    // B145a: without SES API credentials the answer has no account or forecast; the full shape is
    // checked below with a literal answer.
    await op("GET /api/sending/capacity", { query: `?campaign_id=${campaign.id}&count=10` });
    let campaignStatus = "";
    await untilState(
      async () =>
        (campaignStatus = (await send("GET", `/api/campaigns/${campaign.id}`)).body.data.status) ===
        "finished",
      { label: "campaign-finish-wait", progress: () => campaignStatus, stallMs: 10_000 },
    );
    // A view and a click, through the real pixel and redirect.
    const db = new Database(join(target.dataDir, "projects", "main", "iglo-email.db"), {
      readonly: true,
    });
    const link = asBody<{ uuid: string }>(
      db.query("SELECT uuid FROM links ORDER BY id DESC LIMIT 1").get(),
    );
    const sendLink = asBody<{ uuid: string }>(
      db.query("SELECT uuid FROM links WHERE url = 'https://example.test/t'").get(),
    );
    db.close();
    await send("GET", `/campaign/${campaign.uuid}/${subscriber.uuid}/px.png`, {
      auth: null,
    });
    await send("GET", `/link/${link.uuid}/${campaign.uuid}/${subscriber.uuid}`, { auth: null });
    for (const type of ["views", "clicks", "bounces", "links"]) {
      await op("GET /api/campaigns/analytics/{type}", {
        params: { type },
        query: `?id=${campaign.id}&from=2020-01-01&to=2099-01-01`,
      });
    }
    for (const type of ["views", "clicks", "bounces", "links"]) {
      await op("GET /api/lists/analytics/{type}", {
        params: { type },
        query: `?id=${list.id}&from=2020-01-01&to=2099-01-01`,
      });
    }
    // A send's view and click have no campaign. Every tracked row is shown, and cleared.
    await send("GET", `/m/${send0.uuid}/px.png`, { auth: null });
    await send("GET", `/m/${send0.uuid}/link/${sendLink.uuid}`, { auth: null });
    const trackedReply = await op("GET /api/subscribers/{id}/activity", {
      params: { id: subscriber.id },
    });
    const tracked = asBody<{
      campaign_views: Array<{ id: unknown }>;
      link_clicks: Array<{ campaign_id: unknown }>;
    }>(trackedReply.body.data);
    check(
      tracked.campaign_views.some((row: { id: unknown }) => row.id === null) &&
        tracked.campaign_views.some((row: { id: unknown }) => row.id === campaign.id) &&
        tracked.link_clicks.some((row: { campaign_id: unknown }) => row.campaign_id === null) &&
        tracked.link_clicks.some(
          (row: { campaign_id: unknown }) => row.campaign_id === campaign.id,
        ),
      "activity-of-sends",
    );
    const exported = await op("GET /api/subscribers/{id}/export", {
      params: { id: subscriber.id },
    });
    check(exported.body.sends.length && exported.body.events.length, "export-native-sections");
    await op("GET /api/subscribers/{id}/activity", {
      params: { id: other.id },
    });
    for (const type of ["campaign_views", "link_clicks"]) {
      await op("DELETE /api/subscribers/{id}/activity/{type}", {
        params: { id: subscriber.id, type },
      });
    }
    await op("DELETE /api/subscribers/{id}/activity/{type}", {
      params: { id: subscriber.id, type: "views" },
      expect: 400,
    });
    check(
      JSON.stringify(
        (
          await op("GET /api/subscribers/{id}/activity", {
            params: { id: subscriber.id },
          })
        ).body.data,
      ) === '{"campaign_views":[],"link_clicks":[]}',
      "activity-cleared",
    );

    await op("GET /api/dashboard/counts");
    await op("GET /api/dashboard/charts");
    await op("GET /api/dashboard/campaigns");
    const dropped = (
      await op("POST /api/campaigns", {
        body: {
          name: "doomed",
          subject: "x",
          lists: [list.id],
          content_type: "html",
          body: "x",
        },
      })
    ).body.data;
    await op("DELETE /api/campaigns/{id}", { params: { id: dropped.id } });
    const dropped2 = (
      await op("POST /api/campaigns", {
        body: {
          name: "doomed",
          subject: "x",
          lists: [list.id],
          content_type: "html",
          body: "x",
        },
      })
    ).body.data;
    await op("DELETE /api/campaigns", { query: `?id=${dropped2.id}` });

    // Media.
    const media = (await op("POST /api/media", { raw: pixel() })).body.data;
    await op("GET /api/media");
    await op("GET /api/media/{id}", { params: { id: media.id } });
    await op("DELETE /api/media/{id}", { params: { id: media.id } });

    // Import.
    await op("GET /api/import/subscribers");
    await op("GET /api/import/subscribers/logs");
    const csv = new FormData();
    csv.append(
      "params",
      JSON.stringify({
        mode: "subscribe",
        subscription_status: "confirmed",
        delim: ",",
        lists: [list.id],
        overwrite: true,
      }),
    );
    csv.append(
      "file",
      new File(['email,name,attributes\nimported@fixture.test,Imported,"{}"\n'], "import.csv", {
        type: "text/csv",
      }),
    );
    await op("POST /api/import/subscribers", { raw: csv });
    let importStatus = "";
    await untilState(
      async () =>
        (importStatus = (await send("GET", "/api/import/subscribers")).body.data.status) !==
        "importing",
      { label: "import-wait", progress: () => importStatus, stallMs: 10_000 },
    );
    await op("GET /api/import/subscribers");
    await op("DELETE /api/import/subscribers");

    // Bounces.
    await op("POST /webhooks/bounce", {
      body: {
        email: other.email,
        type: "soft",
        source: "contract",
        meta: { a: 1 },
        campaign_uuid: campaign.uuid,
      },
    });
    // A second, hard bounce for the same subscriber: the bounce list below acts on two rows.
    // (B35 removed the Mailgun bounce that used to supply the second row.)
    await op("POST /webhooks/bounce", {
      body: { email: other.email, type: "hard", source: "contract", meta: { b: 2 } },
    });
    await op("GET /api/subscribers/{id}/bounces", { params: { id: other.id } });
    await op("POST /webhooks/service/{service}", {
      params: { service: "ses" },
      auth: null,
      expect: 400,
    });
    const bounces = (await op("GET /api/bounces")).body.data.results;
    await op("GET /api/bounces/{id}", { params: { id: bounces[0].id } });
    await op("DELETE /api/bounces/{id}", { params: { id: bounces[0].id } });
    await op("PUT /api/bounces/blocklist", { query: `?id=${bounces[1].id}` });
    await op("DELETE /api/bounces", { query: "?all=true" });
    await op("DELETE /api/subscribers/{id}/bounces", {
      params: { id: other.id },
    });

    // Webhooks.
    const hook = (
      await op("POST /api/webhooks", {
        body: { url: receiver.url(), events: ["subscriber.blocklisted"] },
      })
    ).body.data;
    await op("GET /api/webhooks");
    await op("PUT /api/webhooks/{id}", {
      params: { id: hook.id },
      body: { enabled: true },
    });
    await op("POST /api/webhooks/{id}/rotate-secret", {
      params: { id: hook.id },
      body: { overlap_hours: 1 },
    });
    await op("POST /api/webhooks/{id}/rotate-secret", {
      params: { id: 999_999 },
      body: {},
      expect: 404,
    });
    await op("PUT /api/subscribers/{id}/blocklist", {
      params: { id: other.id },
    });
    await op("PUT /api/subscribers/blocklist", {
      body: { ids: [external.id] },
    });
    await receiver.waitFor(1);
    await op("GET /api/webhooks/{id}/deliveries", { params: { id: hook.id } });
    await op("DELETE /api/webhooks/{id}", { params: { id: hook.id } });

    // Public.
    await op("GET /api/public/lists", { auth: null });
    await op("GET /api/public/archive", { auth: null });
    await op("POST /api/public/subscription", {
      auth: null,
      body: {
        name: "P",
        email: "public@fixture.test",
        list_uuids: [list.uuid],
      },
    });
    await op("GET /api/public/captcha/altcha", { auth: null, expect: 404 });
    // With ALTCHA active it answers a challenge; the setting goes back afterwards.
    const priorCaptcha = (await send("GET", "/api/settings")).body.data["security.captcha"];
    const captcha = {
      altcha: { enabled: true, complexity: 1000 },
      hcaptcha: { enabled: false, key: "", secret: "" },
    };
    await send("PUT", "/api/settings/security.captcha", { body: captcha });
    await op("GET /api/public/captcha/altcha", { auth: null });
    await send("PUT", "/api/settings/security.captcha", { body: priorCaptcha });

    // Settings and logs.
    await op("GET /api/settings");
    await op("PUT /api/settings/{key}", {
      params: { key: "app.site_name" },
      body: "Contract",
    });
    await op("PUT /api/settings", {
      body: (await send("GET", "/api/settings")).body.data,
    });
    await op("POST /api/settings/smtp/test", {
      body: {
        ...settings.smtp[0],
        enabled: true,
        host: sink.host,
        port: sink.port,
        auth_protocol: "none",
        username: "",
        password: "",
        tls_type: "none",
        email_headers: [],
        email: "smtp-test@fixture.test",
      },
    });
    // B162a (D188): with the instance's sources module off (a new instance's default) the source
    // routes are absent, a documented 404; turned on, they answer.
    await op("POST /api/settings/source/test", { body: {}, expect: 404 });
    await op("GET /api/settings/source/retries", { expect: 404 });
    await configure("PUT", "/api/settings/sources.enabled", { body: true });
    // B150a (D170): Test connection of unsaved source keys. A loopback URL is refused by the
    // private-address block, so the report's sign-in step fails without a PocketBase.
    const sourceTest = await op("POST /api/settings/source/test", {
      body: {
        "source.connector": "pocketbase",
        "source.url": "http://127.0.0.1:9",
        "source.identity": "iglo@fixture.test",
        "source.password": "fixture-password",
      },
    });
    check(sourceTest.body.data.ok === false, "source-test-refused");
    // B155f (D181): the retry queue of a project with no source: no stream, no rows.
    const retries = await op("GET /api/settings/source/retries");
    check(
      retries.body.data.stream === null && retries.body.data.results.length === 0,
      "source-retries-no-source",
    );
    // A configured project: a secret that exists once set comes back masked. B139 (D154): the
    // project's secret is the hCaptcha one; SMTP, DKIM, S3, the bounce providers and their secrets are
    // instance keys, served on the instance host outside this document.
    const current = (await op("GET /api/settings")).body.data;
    await op("PUT /api/settings", {
      body: {
        ...current,
        "security.captcha": {
          ...current["security.captcha"],
          hcaptcha: { ...current["security.captcha"].hcaptcha, secret: "hcaptcha-secret" },
        },
      },
    });
    const configured = (await op("GET /api/settings")).body.data;
    check(/^•+$/.test(configured["security.captcha"].hcaptcha.secret), "settings-masked");
    // A client leaves the masked secret out of its save by blanking it.
    await op("PUT /api/settings", {
      body: {
        ...configured,
        "security.captcha": {
          ...configured["security.captcha"],
          hcaptcha: { ...configured["security.captcha"].hcaptcha, secret: "" },
        },
      },
    });
    check(
      /^•+$/.test((await op("GET /api/settings")).body.data["security.captcha"].hcaptcha.secret),
      "settings-secret-kept",
    );
    await op("GET /api/logs");

    // Session-only: a human's second factor, then logout.
    const cookies = await session(target.baseUrl, target.admin);
    const self = (await send("GET", "/api/profile", { auth: null, headers: cookies })).body.data.id;
    await op("GET /api/profile", { auth: null, headers: cookies });
    const factor = (
      await op("GET /api/users/{id}/twofa/totp", {
        params: { id: self },
        auth: null,
        headers: cookies,
      })
    ).body.data;
    await op("PUT /api/users/{id}/twofa", {
      params: { id: self },
      auth: null,
      headers: cookies,
      body: { secret: factor.secret, code: totp(factor.secret), password: target.admin.password },
    });
    await op("DELETE /api/users/{id}/twofa", {
      params: { id: self },
      auth: null,
      headers: cookies,
      body: { password: target.admin.password },
    });
    await op("POST /api/logout", { auth: null, headers: cookies });

    // Maintenance.
    await op("DELETE /api/maintenance/subscribers/{type}", {
      params: { type: "orphan" },
    });
    await op("DELETE /api/maintenance/analytics/{type}", {
      params: { type: "views" },
      query: "?before_date=2000-01-01T00:00:00Z",
    });
    await op("GET /api/maintenance/analytics/{type}/export", {
      params: { type: "clicks" },
      query: "?since=2000-01-01T00:00:00Z",
    });
    await op("DELETE /api/maintenance/subscriptions/unconfirmed", {
      query: "?before_date=2000-01-01T00:00:00Z",
    });

    for (const external_id of ["ext-4", "ext-5"]) {
      await op("POST /api/subscribers", {
        body: {
          email: `${external_id}@fixture.test`,
          name: "E",
          status: "enabled",
          lists: [list.id],
          external_id,
        },
      });
    }
    await op("DELETE /api/subscribers/external/{external_id}", {
      params: { external_id: "ext-4" },
    });
    await op("DELETE /api/subscribers/external", {
      query: "?external_id=ext-5",
    });
    await op("DELETE /api/subscribers/{id}", { params: { id: other.id } });
    await op("DELETE /api/subscribers", { query: `?id=${subscriber.id}` });
    // B124 (D125): an address nothing has suppressed is removed from no suppression: a count of 0.
    await op("DELETE /api/suppressions", { body: { email: "nobody@example.test" } });
    await op("DELETE /api/templates/{id}", { params: { id: txTemplate.id } });
    await op("GET /api/mcp", { expect: 405 });
    await op("POST /api/mcp", { body: { jsonrpc: "2.0", id: 1, method: "ping" } });
    // B186 (D206): address validation and instance-wide address rules. Validation stays off on
    // the contract instance, so no network or DNS check runs; the rule itself exercises AddressRule,
    // AddressRuleInput and AddressVerdict (both matched and clean).
    const rule = (
      await op("POST /api/address-rules", {
        body: {
          value: "blocked.example.test",
          action: "block",
          note: "openapi contract",
        },
      })
    ).body.data;
    await op("GET /api/address-rules");
    await op("GET /api/address-rules/{id}", { params: { id: rule.id } });
    await op("POST /api/validate", { body: { email: "someone@blocked.example.test" } });
    await op("POST /api/validate/batch", {
      body: { emails: ["someone@gmail.com", "someone@blocked.example.test"] },
    });
    await op("DELETE /api/address-rules/{id}", { params: { id: rule.id } });

    // B191 (D207): deliverability endpoints and schemas. The compiled production instance has no
    // SNS certificate stand-in, so seed one SES message and event directly in the project database
    // to exercise every response shape (overview, series, domains, messages, timeline, recipient,
    // problems, ingestion, export).
    const sesDb = new Database(join(target.dataDir, "projects", "main", "iglo-email.db"));
    let sesMessageId = 0;
    try {
      sesDb.run("PRAGMA busy_timeout = 5000");
      const nowIso = new Date().toISOString();
      sesDb.run(
        `INSERT INTO ses_messages (
           ses_id, message_id, kind, recipient, recipient_domain, sender_domain, subject,
           sent_at, send_seen, status, bounce_type, delivered_at, bounced_at, opened_at, clicked_at,
           opens, clicks, updated_at
         ) VALUES (?, ?, 'tx', ?, ?, ?, ?, ?, 1, 'bounced', 'hard', ?, ?, ?, ?, 1, 1, ?)`,
        [
          "ses-openapi-1",
          "<openapi-1@127.0.0.1>",
          "openapi@example.test",
          "example.test",
          "send.example.test",
          "OpenAPI contract",
          nowIso,
          nowIso,
          nowIso,
          nowIso,
          nowIso,
          nowIso,
        ],
      );
      const row = sesDb
        .query<{ id: number }, [string]>("SELECT id FROM ses_messages WHERE ses_id = ?")
        .get("ses-openapi-1");
      sesMessageId = Number(row?.id ?? 0);
      sesDb.run(
        `INSERT INTO ses_events (message_id, type, occurred_at, received_at, detail)
         VALUES (?, 'Bounce', ?, ?, ?)`,
        [
          sesMessageId,
          nowIso,
          nowIso,
          JSON.stringify({ bounce_type: "Permanent", status: "5.1.1" }),
        ],
      );
    } finally {
      sesDb.close();
    }
    await op("GET /api/deliverability/overview");
    await op("GET /api/deliverability/dmarc");
    await op("GET /api/deliverability/reputation");
    await op("GET /api/deliverability/domains");
    await op("GET /api/deliverability/messages");
    await op("GET /api/deliverability/messages/{id}", { params: { id: sesMessageId } });
    await op("GET /api/deliverability/recipient", { query: "?email=openapi@example.test" });
    await op("GET /api/deliverability/problems");
    await op("GET /api/deliverability/ingestion");
    await op("GET /api/deliverability/export");

    // Past the last page.
    for (const key of paged) {
      await op(key, { query: "?page=999" });
    }
    await op("GET /api/public/archive", { auth: null, query: "?page=999" });
    for (const tab of ["subscriber-events", "enrollments", "sends"]) {
      await op(`GET /api/subscribers/{id}/${tab}`, {
        params: { id: shared.id },
        query: "?page=999",
      });
    }

    // Dropped in 07: each is a plain 404, not a hidden route.
    for (const path of ["/api/config", "/api/lang/en", "/api/about", "/api/events"]) {
      check((await send("GET", path)).status === 404, `dropped-${path}`);
    }

    // Every protected operation refuses without a credential, in the error envelope.
    const operations = Object.entries(document.paths).flatMap(([template, item]) =>
      Object.entries(item).map(([method, operation]) => ({
        key: `${method.toUpperCase()} ${template}`,
        operation,
      })),
    );
    // Path parameters: the document's type has to be what the route takes. Numeric IDs are
    // `integer`, everything else is text. A non-number for an integer is a plain 400.
    const httpMethods = new Set([
      "get",
      "put",
      "post",
      "delete",
      "options",
      "head",
      "patch",
      "trace",
    ]);
    const integerParams = new Set(["id", "step"]);
    const pathTypeProblems = (paths: Record<string, any>) =>
      Object.entries(paths).flatMap(([template, item]) =>
        Object.entries(asBody<Record<string, any>>(item)).flatMap(([method, operation]) => {
          // Path-level keys that are not operations (`parameters`, `summary`, ...).
          if (!httpMethods.has(method)) {
            if (["parameters", "summary", "description", "servers"].includes(method)) {
              return [];
            }
            return [`${template}: unexpected path key ${method}`];
          }
          if (!operation || !Array.isArray(operation.parameters)) {
            return [`${method.toUpperCase()} ${template}: no parameter list`];
          }
          return asBody<Array<{ in: string; name: string; schema?: { type?: string } }>>(
            operation.parameters,
          )
            .filter((parameter) => parameter.in === "path")
            .filter(({ name, schema }) => (schema?.type === "integer") !== integerParams.has(name))
            .map(
              ({ name, schema }) =>
                `${method.toUpperCase()} ${template}: {${name}} is ${schema?.type}`,
            );
        }),
      );
    const problems = pathTypeProblems(document.paths);
    if (problems.length) {
      throw new Error(`FAIL openapi-path-types: ${problems.join("; ")}`);
    }
    // The check itself has to fail on a deliberately wrong type.
    const wrong = structuredClone(document.paths);
    for (const item of Object.values(wrong)) {
      for (const operation of Object.values(item)) {
        for (const parameter of operation.parameters) {
          if (parameter.in === "path" && parameter.name === "step") {
            parameter.schema = { type: "string" };
          }
        }
      }
    }
    check(pathTypeProblems(wrong).length > 0, "openapi-path-types-detects-wrong-type");
    check(
      pathTypeProblems({ "/x/{id}": { parameters: [], summary: "s" } }).length === 0,
      "openapi-path-types-skips-path-level-keys",
    );
    check(
      pathTypeProblems({ "/x/{id}": { bogus: {} } })[0] === "/x/{id}: unexpected path key bogus",
      "openapi-path-types-names-unexpected-key",
    );
    check(
      pathTypeProblems({ "/x": { get: {} } })[0] === "GET /x: no parameter list",
      "openapi-path-types-names-missing-parameters",
    );
    for (const { key, operation } of operations) {
      const names = asBody<Array<{ in: string; name: string }>>(operation.parameters)
        .filter((parameter) => parameter.in === "path")
        .map(({ name }) => name);
      for (const tested of names.filter((name) => integerParams.has(name))) {
        check(
          (
            await send(
              key.split(" ")[0]!,
              key
                .split(" ")[1]!
                .replaceAll(/\{(\w+)\}/g, (_, name: string) =>
                  name === tested ? "x" : integerParams.has(name) ? "999999" : "x",
                ),
            )
          ).status === 400,
          `openapi-path-type-${key}-${tested}`,
        );
      }
    }

    const secured = operations.filter(({ operation }) => operation.security?.length !== 0);
    for (const { key, operation } of secured) {
      await op(key, {
        ...placeholders(key, "999999"),
        auth: null,
        // An operation that documents 401 refuses a missing credential with it (MCP); others 403.
        expect: operation.responses["401"] ? 401 : 403,
      });
    }

    // And names its permission to a caller without one. An operation refused for a permission
    // has to document it: the annotation is not optional.
    const none = (
      await send("POST", "/api/roles/users", {
        body: { name: "none", permissions: [] },
      })
    ).body.data;
    const caller = (
      await send("POST", "/api/users", {
        body: {
          username: "none",
          type: "api",
          status: "enabled",
          user_role_id: none.id,
        },
      })
    ).body.data;
    const denied = `Basic ${btoa(`none:${caller.password}`)}`;
    const refusal = (reply: Reply) =>
      reply.status === 403 && String(reply.body?.message ?? "").startsWith("permission denied");
    /** The query an operation cannot be reached without. */
    const reachable = operations.filter(
      ({ operation }) =>
        operation.security?.length !== 0 && !operation.security?.[0]?.SessionCookie,
    );
    for (const { key, operation } of reachable) {
      const permissions = asBody<Array<string> | undefined>(operation["x-required-permissions"]);
      const query = needed(operation);
      if (permissions) {
        const reply = await op(key, {
          ...placeholders(key, "999999"),
          query,
          auth: denied,
          expect: 403,
        });
        // A grant on a list is refused without naming it, as upstream's list checks are.
        const named = permissions[0]!.startsWith("list:")
          ? "permission denied"
          : `permission denied: ${permissions[0]}`;
        check(reply.body.message === named, `permission-${key}`);
      } else {
        const reply = await send(key.split(" ")[0]!, filled(key), {
          query,
          auth: denied,
        });
        check(!refusal(reply), `unannotated-permission-${key}`);
      }
    }

    // What an operation documents is enough, and each conjunction is needed: this is what a
    // least-privilege role is built from. Reads only, so nothing changes.
    const holders = new Map<string, string>();
    const holding = async (permissions: Array<string>) => {
      const name = permissions.join(",");
      if (!holders.has(name)) {
        holders.set(name, await credential(`holder-${holders.size}`, permissions));
      }
      return holders.get(name)!;
    };
    for (const { key, operation } of reachable) {
      const permissions = asBody<Array<string>>(operation["x-required-permissions"] ?? []);
      const also = asBody<Array<Array<string>>>(operation["x-also-required-permissions"] ?? []);
      const query = needed(operation);
      if (!key.startsWith("GET ")) {
        continue;
      }
      const grants = permissions.filter((permission) => !permission.startsWith("list:"));
      for (const grant of grants) {
        const reply = await send("GET", filled(key), {
          query,
          auth: await holding([grant, ...also.map((group) => group[0]!)]),
        });
        check(!refusal(reply), `permission-enough-${key}-${grant}`);
      }
      if (also.length && grants[0]) {
        check(
          refusal(
            await send("GET", filled(key), {
              query,
              auth: await holding([grants[0]]),
            }),
          ),
          `permission-conjunction-${key}`,
        );
      }
    }

    // A malformed ID, and a well-formed one nothing has.
    for (const { key, operation } of operations) {
      if (operation.responses["400"] && key.includes("{id}") && !key.includes("twofa")) {
        await op(key, { ...placeholders(key, "not-a-number"), expect: 400 });
      }
      if (operation.responses["404"] && key.includes("{id}") && !operation.requestBody) {
        await op(key, { ...placeholders(key, "999999"), expect: 404 });
      }
    }
    // A well-formed ID nothing has (D138). listmonk answers 400 for some absent records (a list,
    // bounce, user, template, campaign or transactional reference), 404 for others, and 200 for a
    // delete of nothing. A failure answer's code is `not_found`, and every answer is checked
    // against the operation's own response for its status, so a status the document does not list
    // fails here. Every failure is collected, so one run names them all. A PUT by ID is probed
    // below, with a body the server reads before it looks the ID up.
    // Three answer an absent ID with an invalid_fields refusal that their messages name, and that
    // not_found would not describe: a delete that checks the last active Super Admin before
    // the lookup, a delete refused for "non-existent or default" (one message for both), and a
    // default set of a template that is not a campaign's. The first two keep listmonk's status and
    // message. The default set answers 400 where upstream answers 200 with the template list: a
    // marked difference (src/openapi/differences.ts, "Template default target").
    const refusedAbsent = new Set([
      "DELETE /api/users/{id}",
      "DELETE /api/templates/{id}",
      "PUT /api/templates/{id}/default",
    ]);
    // B117c r1: these answer 200 for a missing ID, as upstream does (checked against upstream at
    // 6fcd95f): the three listed reads and writes, and the deletes that answer 200 for a delete of
    // nothing. Each is pinned to its status, so a 2xx from any other endpoint fails instead of passing
    // as "any 2xx".
    const absentAnswers = new Map<string, number>([
      ["PUT /api/subscribers/{id}/blocklist", 200],
      ["GET /api/subscribers/{id}/bounces", 200],
      ["GET /api/subscribers/{id}/activity", 200],
      ["DELETE /api/roles/{id}", 200],
      ["DELETE /api/lists/{id}", 200],
      ["DELETE /api/subscribers/{id}", 200],
      ["DELETE /api/subscribers/{id}/bounces", 200],
      ["DELETE /api/bounces/{id}", 200],
    ]);
    const absentFailures: Array<string> = [];
    for (const { key, operation } of operations) {
      // One path parameter only: the others would take a placeholder that is not an ID.
      const params = key.match(/\{\w+\}/g) ?? [];
      if (
        params.length === 1 &&
        key.includes("{id}") &&
        !operation.requestBody &&
        !key.includes("twofa")
      ) {
        try {
          const reply = await op(key, {
            ...placeholders(key, "999999"),
            query: needed(operation),
            expect: [200, 400, 404],
          });
          const code = reply.body?.code;
          const pinned = absentAnswers.get(key);
          check(
            pinned !== undefined
              ? reply.status === pinned
              : reply.status >= 400 &&
                  (code === "not_found" || (refusedAbsent.has(key) && code === "invalid_fields")),
            `not-found-${key} ${reply.status} ${reply.text.slice(0, 200)}`,
          );
        } catch (error) {
          absentFailures.push(error instanceof Error ? error.message : String(error));
        }
      }
    }
    const absent = await op("PUT /api/subscribers/{id}", {
      params: { id: "999999" },
      body: { email: "absent@example.test", name: "Absent", status: "enabled", lists: [] },
      expect: 400,
    });
    check(absent.body?.code === "not_found", "not-found-400-put-subscriber");
    if (absentFailures.length) {
      throw new Error(`FAIL openapi-absent:\n${absentFailures.join("\n")}`);
    }

    // A campaign's skipped list is empty here: a consent skip races the runner's push, which a
    // production run cannot hold still. The item's schema is checked against the shape the runner
    // writes (D131); the runner's own skips are tested in process (test/campaigns/runner).
    const skippedDelivery = {
      subscriber_id: 1,
      status: "skipped",
      reason: "unsubscribed",
      at: new Date().toISOString(),
    };
    check(
      validate(
        document,
        { $ref: "#/components/schemas/CampaignSkippedDelivery" },
        skippedDelivery,
        "$",
        0,
        checked,
      ).length === 0,
      "skipped-delivery-shape",
    );
    // An event's started or exited sequence (B127) is checked against the shape the events list writes.
    // The production run starts no sequence whose link it could list here, so the item is checked alone.
    const eventLink = { enrollment_id: 1, sequence_id: 1, sequence_name: "Onboarding" };
    check(
      validate(
        document,
        { $ref: "#/components/schemas/EventSequenceLink" },
        eventLink,
        "$",
        0,
        checked,
      ).length === 0,
      "event-sequence-link-shape",
    );
    // A capacity answer with SES API credentials (B145a). The production run has no SES account to
    // read, so the shape test/projects/capacity.test.ts receives from its stand-in is checked alone.
    const capacityAnswer = {
      available: true,
      reason: null,
      error: null,
      rate: { setting: 10, ses: 20, effective: 10 },
      account: {
        max_send_rate: 20,
        max_24_hour_send: 50_000,
        sent_last_24_hours: 3000,
        production_access_enabled: true,
        sending_enabled: true,
        read_at: "2026-01-02T03:04:05.000Z",
        age_seconds: 0,
      },
      forecast: {
        start: "2026-01-02T03:04:05.000Z",
        window_start: "2026-01-01T03:34:05.000Z",
        window_end: "2026-01-02T03:34:05.000Z",
        still_counted: 2980,
        outside: 1000,
        baseline: 21,
        planned: 19_750,
        candidate: 18_000,
        demand: 22_751,
        quota: 50_000,
        headroom: 27_249,
        fits: true,
      },
    };
    check(
      validate(
        document,
        { $ref: "#/components/schemas/SendingCapacity" },
        capacityAnswer,
        "$",
        0,
        checked,
      ).length === 0,
      "sending-capacity-shape",
    );
    // An antispam hit (#401) needs mail delivered through SES, which this run has none of; the
    // shape test/inbox/filter.test.ts reads from a delivered message is checked alone.
    const filterHit: FilterHit = {
      rule: "unknown-unverified",
      mode: "shadow",
      action: "spam",
      reason: "unverified sender is not trusted in this mailbox",
      at: "2026-01-02T03:04:05.000Z",
    };
    check(
      validate(
        document,
        { $ref: "#/components/schemas/InboxFilterHit" },
        filterHit,
        "$",
        0,
        checked,
      ).length === 0,
      "inbox-filter-hit-shape",
    );
    // Nothing documented went unexercised.
    for (const name of Object.keys(document.components.schemas)) {
      check(checked.has(name), `unchecked-schema-${name}`);
    }
    for (const { key, operation } of operations) {
      const statuses = seen.get(key);
      check(statuses, `unexercised-${key}`);
      for (const success of ["200", "204"]) {
        if (operation.responses[success]) {
          check(statuses!.has(Number(success)), `no-success-${key}`);
        }
      }
    }
  } finally {
    await receiver.close();
    refusing.stop(true);
  }
}
