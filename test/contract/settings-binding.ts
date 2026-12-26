// Representative HTTP binding cases shared with the pinned reference.
import type { Credentials, Mode } from "@/test/contract/types";
import { withBlankPasswords } from "@/test/contract/settings-candidate";
import { acceptedWrite, settingsFetch } from "@/test/contract/settings-reference-fetch";
import { asBody } from "@/test/read-body";

const check = (condition: unknown, label: string) => {
  if (!condition) {
    throw new Error(`FAIL settings-binding-${label}`);
  }
};

export async function runSettingsBinding(target: {
  mode: Mode;
  baseUrl: string;
  credentials: Credentials;
}) {
  const auth = `Basic ${btoa(`${target.credentials.user}:${target.credentials.token}`)}`;
  const request = (path: string, init: RequestInit) =>
    settingsFetch(target.baseUrl + path, init, target.mode === "reference");
  const get = async () =>
    asBody<{ data: Record<string, any> }>(
      await (await request("/api/settings", { headers: { Authorization: auth } })).json(),
    ).data;
  // Every write goes through acceptedWrite under its case label: a reference write that upstream
  // accepts is checked for reloadable SMTP items, and its reload is awaited before the next request.
  const put = (label: string, body: string, type = "application/json", path = "/api/settings") =>
    acceptedWrite(target, label, () =>
      request(path, {
        method: "PUT",
        headers: { Authorization: auth, "Content-Type": type },
        body,
      }),
    );
  // Blanked: the XML writes below replace the SMTP servers, so a mask would have no secret behind it.
  const original = withBlankPasswords(await get());
  // D210 deliberate difference (07-api-and-ui.md): a mask sent back keeps the stored secret, where
  // upstream stores the mask. A shorter mask shows which: the served one keeps the secret's length.
  const secretKey = "bounce.sendgrid_key";
  const secret = "synthetic-sendgrid-key";
  for (const value of [secret, "•"]) {
    const body = JSON.stringify({ ...original, [secretKey]: value });
    check((await put("masked-secret", body)).status === 200, "masked-secret");
  }
  const kept = target.mode === "reference" ? 1 : secret.length;
  check((await get())[secretKey] === "•".repeat(kept), "masked-secret-projection");
  // AppLang, UploadProvider and the SMTP pool fields stay set: upstream stores a missing one as "" and exits on the next reload
  // (app.lang panic at cmd/main.go:211, "unknown provider" fatal at cmd/init.go:852, invalid duration at cmd/init.go:747, MaxConns at cmd/init.go:777).
  const base = `<Settings><AppLang>en</AppLang><UploadProvider>filesystem</UploadProvider><AppFromEmail>a@example.invalid</AppFromEmail><SMTP><Enabled>true</Enabled><MaxConns>1</MaxConns><IdleTimeout>15s</IdleTimeout><WaitTimeout>5s</WaitTimeout></SMTP><SecuritySessionDuration>7d</SecuritySessionDuration>`;
  const xml = (contents: string) => base + contents + "</Settings>";
  for (const [label, contents, expected] of [
    ["empty-scalars", "<AppMaxSendErrors/><EnablePublicArchive/>", 0],
    ["nel-padding", "<AppMaxSendErrors>\u0085 42 \u0085</AppMaxSendErrors>", 42],
  ] as const) {
    check((await put(label, xml(contents), "application/xml")).status === 200, label);
    const result = await get();
    check(
      result["app.max_send_errors"] === expected && result["app.enable_public_archive"] === false,
      `${label}-projection`,
    );
  }
  check(
    (
      await put(
        "repeated-slice",
        xml("<AppNotifyEmails/><AppNotifyEmails>ops@example.test</AppNotifyEmails>"),
        "application/xml",
      )
    ).status === 200,
    "repeated-slice",
  );
  check(
    JSON.stringify((await get())["app.notify_emails"]) === '["","ops@example.test"]',
    "repeated-slice-projection",
  );
  check(
    (await put("unconsumed-suffix", xml("") + "<broken", "application/xml")).status === 200,
    "unconsumed-suffix",
  );
  const suffixBytes = new Uint8Array([...new TextEncoder().encode(xml("")), 255]);
  check(
    (
      await acceptedWrite(target, "unconsumed-invalid-utf8", () =>
        request("/api/settings", {
          method: "PUT",
          headers: { Authorization: auth, "Content-Type": "application/xml" },
          body: suffixBytes,
        }),
      )
    ).status === 200,
    "unconsumed-invalid-utf8",
  );
  const badBytes = new Uint8Array([
    ...new TextEncoder().encode(base + "<AppSiteName>"),
    255,
    ...new TextEncoder().encode("</AppSiteName></Settings>"),
  ]);
  const beforeBytes = await get();
  check(
    (
      await request("/api/settings", {
        method: "PUT",
        headers: { Authorization: auth, "Content-Type": "application/xml" },
        body: badBytes,
      })
    ).status === 400,
    "consumed-invalid-utf8",
  );
  check(
    JSON.stringify(await get()) === JSON.stringify(beforeBytes),
    "consumed-invalid-utf8-no-write",
  );
  check(
    (await put("doctype", "<!DOCTYPE Settings>" + xml(""), "application/xml")).status === 200,
    "doctype",
  );
  check(
    (
      await put(
        "declaration-metadata",
        '<?xml version="1.0" encoding="UTF-8"?>' + xml("<Unknown><Thing/></Unknown>"),
        "text/xml",
      )
    ).status === 200,
    "declaration-metadata",
  );
  check(
    (await put("empty-nullable-role", xml("<OIDC><DefaultUserRoleID/></OIDC>"), "application/xml"))
      .status === 200,
    "empty-nullable-role",
  );
  check(
    (await get())["security.oidc"].default_user_role_id === null,
    "empty-nullable-role-projection",
  );
  check(
    (
      await put(
        "omitted-pointer-role",
        xml("<OIDC><Roles><Claim>x</Claim><Match>y</Match></Roles></OIDC>"),
        "application/xml",
      )
    ).status === 200,
    "omitted-pointer-role",
  );
  for (const [label, body] of [
    ["bom-scalar", xml("<AppMaxSendErrors>\ufeff42\ufeff</AppMaxSendErrors>")],
    ["unsupported-map", xml("<BounceActions><x><Count>1</Count></x></BounceActions>")],
    ["incomplete", xml("").slice(0, -8)],
    ["unknown-entity", xml("<AppSiteName>&bad;</AppSiteName>")],
    [
      "empty-pointer-role",
      xml("<OIDC><Roles><Claim>x</Claim><Match>y</Match><UserRoleID/></Roles></OIDC>"),
    ],
  ] as const) {
    const before = await get();
    check((await put(label, body, "application/xml")).status === 400, label);
    check(JSON.stringify(await get()) === JSON.stringify(before), `${label}-no-write`);
  }
  const longS: Record<string, unknown> = { ...original, "app.ſite_name": "folded" };
  delete longS["app.site_name"];
  check((await put("long-s", JSON.stringify(longS))).status === 200, "long-s");
  check((await get())["app.site_name"] === "folded", "long-s-projection");
  const sharpS: Record<string, unknown> = { ...original, "app.ßite_name": "ignored" };
  delete sharpS["app.site_name"];
  const sharp = await put("sharp-s", JSON.stringify(sharpS));
  if (target.mode === "normal") {
    // Deliberate difference (B139, D154): a name that binds no setting is a 400 that names it,
    // with nothing written; upstream ignores it and zeroes the missing site name.
    check(sharp.status === 400 && (await sharp.text()).includes("app.ßite_name"), "sharp-s");
    check((await get())["app.site_name"] === "folded", "sharp-s-projection");
  } else {
    check(sharp.status === 200, "sharp-s");
    check((await get())["app.site_name"] === "", "sharp-s-projection");
  }
  const addMembers = (members: string) =>
    JSON.stringify(original).slice(0, -1) + "," + members + "}";
  for (const [label, members, field, expected] of [
    [
      "root-duplicate-null",
      '"app.site_name":"first","APP.SITE_NAME":null',
      "app.site_name",
      "first",
    ],
    [
      "nested-alias",
      '"security.captcha":{"hcaptcha":{"key":"a"},"HCAPTCHA":{"KEY":"b","secret":null}}',
      "security.captcha.hcaptcha.key",
      "b",
    ],
    [
      "nested-kelvin",
      '"security.captcha":{"hcaptcha":{"\u212aey":"kelvin"}}',
      "security.captcha.hcaptcha.key",
      "kelvin",
    ],
    [
      "slice-reset",
      '"app.notify_emails":["a@example.test"],"APP.NOTIFY_EMAILS":null,"app.notify_emails":["b@example.test",null]',
      "app.notify_emails",
      ["b@example.test", ""],
    ],
    [
      "map-duplicate",
      '"bounce.actions":{"bounce":{"count":1,"action":"unsubscribe"}},"BOUNCE.ACTIONS":{"bounce":{"count":2,"action":"none"}}',
      "bounce.actions.bounce",
      { count: 2, action: "none" },
    ],
    [
      "nullable",
      '"security.oidc":{"roles":[{"claim":"x","match":"y","user_role_id":null}]}',
      "security.oidc.roles",
      [{ claim: "x", match: "y" }],
    ],
  ] as const) {
    check((await put(label, addMembers(members))).status === 200, label);
    let value: any = await get();
    if (label === "nested-alias" || label === "nested-kelvin") {
      value = value["security.captcha"].hcaptcha.key;
    } else if (label === "map-duplicate") {
      value = value["bounce.actions"].bounce;
    } else if (label === "nullable") {
      value = value["security.oidc"].roles;
    } else {
      value = value[field];
    }
    check(JSON.stringify(value) === JSON.stringify(expected), `${label}-projection`);
  }
  for (const members of [
    '"app.max_send_errors":1e999',
    '"app.max_send_errors":1.0',
    '"unknown":{"x":}',
  ]) {
    const before = await get();
    check(
      (await put("bad-json-or-number", addMembers(members))).status === 400,
      "bad-json-or-number",
    );
    check(JSON.stringify(await get()) === JSON.stringify(before), "bad-json-or-number-no-write");
  }
  // Deliberate difference (B139, D154): iglo.email refuses a key that is no setting, naming it.
  const metadata = await put("unused-large-metadata", addMembers('"unknown":{"x":1e999}'));
  check(
    target.mode === "normal"
      ? metadata.status === 400 && (await metadata.text()).includes("unknown")
      : metadata.status === 200,
    "unused-large-metadata",
  );
  for (const [label, type, body, message] of [
    [
      "form-valid",
      "application/x-www-form-urlencoded",
      "AppFromEmail=a%40b",
      "at least one `from` address is required",
    ],
    ["form-escape", "application/x-www-form-urlencoded", "x=%zz", "Bad Request"],
    ["form-semicolon", "application/x-www-form-urlencoded", "a=b;c=d", "Bad Request"],
    ["multipart-boundary", "multipart/form-data", "--a\r\n", "Bad Request"],
    ["multipart-malformed", "multipart/form-data; boundary=x", "--x\r\nnope\r\n", "Bad Request"],
    [
      "multipart-valid",
      "multipart/form-data; boundary=x",
      '--x\r\nContent-Disposition: form-data; name="AppFromEmail"\r\n\r\na@example.invalid\r\n--x--\r\n',
      "at least one `from` address is required",
    ],
  ] as const) {
    const before = await get();
    const result = await put(label, body, type);
    check(result.status === 400 && (await result.json()).message === message, label);
    check(JSON.stringify(await get()) === JSON.stringify(before), `${label}-no-write`);
  }
  check(
    (
      await put(
        "key-xml-raw-invalid",
        "<value>hello</value>",
        "application/xml",
        "/api/settings/app.site_name",
      )
    ).status === (target.mode === "reference" ? 500 : 400),
    "key-xml-raw-invalid",
  );
  for (const address of [
    '"quoted local"@example.invalid',
    "A (comment) <a@example.invalid>",
    "a@example.invalid (comment)",
    "Group: a@example.invalid;",
    "=?UTF-8?Q?M=C3=BCller?= <a@example.invalid>",
    "=?ISO-8859-1?Q?Andr=E9?= <a@example.invalid>",
    "a@[IPv6:::1]",
    "a@[127.0.0.1]",
    "a@[IPv6:127.0.0.1]",
    "üñî@example.invalid",
  ]) {
    check(
      (await put("address-valid", JSON.stringify({ ...original, "app.from_email": [address] })))
        .status === 200,
      "address-valid",
    );
    check((await get())["app.from_email"][0] === address, "address-projection");
  }
  for (const address of [
    '""@example.invalid',
    "Group: a@example.invalid, b@example.invalid;",
    "=?x-bad?Q?foo?= <a@example.invalid>",
    "a@[::1]",
    "a..b@example.invalid",
    "a@example.invalid, b@example.invalid",
    '"unclosed <a@example.invalid>',
  ]) {
    const before = await get();
    check(
      (await put("address-invalid", JSON.stringify({ ...original, "app.from_email": [address] })))
        .status === 400,
      "address-invalid",
    );
    check(JSON.stringify(await get()) === JSON.stringify(before), "address-invalid-no-write");
  }
  for (const cron of [
    "@daily",
    "@every 1s",
    "TZ=UTC 0 0 * * *",
    "CRON_TZ=Europe/Warsaw 0 0 * * *",
    "0,,5 0 * * *",
    "*/5 0-23/2 1,15 JAN,MAR MON-FRI",
    "0 0 L * *",
    "0 0 L-2 * *",
    "0 0 15W * *",
    "0 0 LW * *",
    "0 0 * * MON#2",
    "0 0 * * 5L",
    "0 0 ? * SUN",
  ]) {
    check(
      (
        await put(
          "cron-valid",
          JSON.stringify({
            ...original,
            "app.cache_slow_queries": true,
            "app.cache_slow_queries_interval": cron,
          }),
        )
      ).status === 200,
      "cron-valid",
    );
  }
  for (const cron of [
    "@every 1500ms",
    "@reboot",
    "TZ=No/Such 0 0 * * *",
    "0 0 * *",
    "0 0 * JAN/DEC *",
    "0 0 * * 7",
    "0 0 * * * trailing",
  ]) {
    const before = await get();
    check(
      (
        await put(
          "cron-invalid",
          JSON.stringify({
            ...original,
            "app.cache_slow_queries": true,
            "app.cache_slow_queries_interval": cron,
          }),
        )
      ).status === 400,
      "cron-invalid",
    );
    check(JSON.stringify(await get()) === JSON.stringify(before), "cron-invalid-no-write");
  }
  const descriptor = await put(
    "cron-error-envelope",
    JSON.stringify({
      ...original,
      "app.cache_slow_queries": true,
      "app.cache_slow_queries_interval": "@reboot",
    }),
  );
  check(
    descriptor.status === 400 &&
      (await descriptor.json()).message ===
        "Invalid data: slow query cron: unrecognized descriptor: @reboot",
    "cron-error-envelope",
  );
  const fractional = await put(
    "cron-duration-envelope",
    JSON.stringify({
      ...original,
      "app.cache_slow_queries": true,
      "app.cache_slow_queries_interval": "@every 1500ms",
    }),
  );
  check(
    fractional.status === 400 &&
      (await fractional.json()).message ===
        "Invalid data: slow query cron: delay must be a multiple of one second but was 1.5s",
    "cron-duration-envelope",
  );
  check((await put("restore", JSON.stringify(original))).status === 200, "restore");
}
