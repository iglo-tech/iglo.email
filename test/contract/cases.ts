// Reference: listmonk cmd/handlers.go, cmd/lists.go, internal/auth/auth.go at 6fcd95f.
import type { ContractCase, Endpoint, Expectation, VolatileField } from "@/test/contract/types";
import { asBody } from "@/test/read-body";

const wire = (status: number, contentType: string | null, value: string): Expectation => ({
  status,
  contentType,
  body: { kind: "wire", value },
});
const json = (status: number, value: string) => wire(status, "application/json", `${value}\n`);
const ok = json(200, '{"data":true}');
const notFound = json(404, '{"message":"404 unknown endpoint"}');
const invalidID = json(400, '{"message":"invalid ID"}');
const badEscape = wire(400, "text/plain; charset=utf-8", "400 Bad Request");
const html404 = (
  siteName: string,
  heading: string,
  logoAlt: string,
  footerText: string,
  footerLinks: ReadonlyArray<{ readonly text: string; readonly href: string }>,
  customScript: boolean,
  archiveTitle: string | null,
  logoShown: boolean,
): Expectation => ({
  status: 404,
  contentType: "text/html; charset=UTF-8",
  body: {
    kind: "public-404",
    siteName,
    heading,
    logoAlt,
    logoShown,
    footerText,
    footerLinks,
    customScript,
    archiveTitle,
  },
});
const referenceHTML = html404(
  "Mailing list",
  "404 - Not found",
  "404 - Not found",
  "Powered by listmonk",
  [{ text: "listmonk", href: "https://listmonk.app" }],
  true,
  "Mailing list archive - Mailing list",
  true,
);
// B121 (D119): the production 404 is the branded public shell with the site's settings: the site
// name, the custom CSS and JS links, and the logo link. The defaults here are the site defaults.
// B126 (D123, deliberate difference): the heading is "Page not found", the shell has no product
// credit, so there is no footer, and the logo's alt text is the site name.
const productionHTML = html404(
  "Mailing list",
  "Page not found",
  "Mailing list",
  "",
  [],
  true,
  "Mailing list archive - Mailing list",
  // B129 (D127): no logo is set, so the automatic header shows the site name.
  false,
);
const css: Expectation = {
  status: 200,
  contentType: "text/css; charset=utf-8",
  body: { kind: "public-css" },
};
const staticMissing = wire(404, "text/plain; charset=utf-8", "404 page not found\n");
const staticMethod = json(405, '{"message":"Method Not Allowed"}');
const referenceAllow = { allow: "OPTIONS, GET" };
const normalAllow = { allow: "OPTIONS, GET, HEAD" };
const referenceHead = { ...wire(405, null, ""), headers: referenceAllow };
const normalHead = wire(200, "text/css; charset=utf-8", "");
const endpoint = (path: string, expect: Expectation): Endpoint => ({ path, expect });
const same = (path: string, expect: Expectation) => ({
  reference: endpoint(path, expect),
  production: endpoint(path, expect),
  fixture: endpoint(path, expect),
});
const helper = (
  id: string,
  referencePath: string,
  fixturePath: string,
  expected: Expectation,
): ContractCase => ({
  id,
  group: "core",
  fixtureGroup: "staged",
  reference: endpoint(referencePath, expected),
  production: endpoint(referencePath, expected),
  fixture: endpoint(fixturePath, expected),
  auth: "basic",
});
const volatile: ReadonlyArray<VolatileField> = [
  { path: ["data", "id"], kind: "id", bind: "entity" },
  { path: ["data", "owner_id"], kind: "id", bind: "entity" },
  { path: ["data", "other_id"], kind: "id", bind: "other" },
  { path: ["data", "created_at"], kind: "timestamp", bind: "created" },
  { path: ["data", "created_copy"], kind: "timestamp", bind: "created" },
  { path: ["data", "updated_at"], kind: "timestamp", bind: "updated", after: "created" },
];

// Paths are explicit for each target: fixture paths exercise shared helpers and
// do not pretend that their corresponding production domain routes exist.
function freeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) {
      freeze(child);
    }
    Object.freeze(value);
  }
  return value;
}

export const cases: ReadonlyArray<ContractCase> = freeze([
  { id: "health", group: "core", ...same("/health", ok) },
  {
    id: "users-no-session",
    group: "core",
    reference: endpoint("/api/users", json(403, '{"message":"invalid session"}')),
    production: endpoint("/api/users", json(403, '{"message":"invalid session"}')),
  },
  {
    id: "profile-no-session",
    group: "core",
    reference: endpoint("/api/profile", json(403, '{"message":"invalid session"}')),
    production: endpoint("/api/profile", json(403, '{"message":"invalid session"}')),
  },
  {
    id: "logout-no-session",
    group: "core",
    method: "POST",
    reference: endpoint("/api/logout", json(403, '{"message":"invalid session"}')),
    production: endpoint("/api/logout", json(403, '{"message":"invalid session"}')),
  },
  ...[
    ["users-create-type", "{}", "type"],
    ["users-create-status", '{"type":"user"}', "status"],
    ["users-create-username", '{"type":"user","status":"enabled"}', "username"],
    [
      "users-create-email",
      '{"type":"user","status":"enabled","username":"contract-user"}',
      "email",
    ],
    [
      "users-create-password",
      '{"type":"user","status":"enabled","username":"contract-user","email":"user@example.test","password_login":true}',
      "password",
    ],
  ].map(([id, requestBody, field]): ContractCase => ({
    id: id!,
    group: "core",
    method: "POST",
    auth: "basic",
    requestBody: requestBody!,
    requestContentType: "application/json",
    reference: endpoint("/api/users", json(400, `{"message":"Invalid fields: ${field}"}`)),
    production: endpoint("/api/users", json(400, `{"message":"Invalid fields: ${field}"}`)),
  })),
  {
    id: "users-create-malformed-json",
    group: "core",
    method: "POST",
    auth: "basic",
    requestBody: "{",
    requestContentType: "application/json",
    reference: endpoint("/api/users", json(400, '{"message":"Bad Request"}')),
    production: endpoint("/api/users", json(400, '{"message":"Bad Request"}')),
  },
  {
    id: "users-invalid-id",
    group: "core",
    auth: "basic",
    reference: endpoint("/api/users/not-an-id", invalidID),
    production: endpoint("/api/users/not-an-id", invalidID),
  },
  {
    id: "users-fractional-role-id",
    group: "core",
    method: "POST",
    auth: "basic",
    requestContentType: "application/json",
    requestBody:
      '{"username":"synthetic-user","type":"api","status":"enabled","user_role_id":1.0000000000000001}',
    reference: endpoint("/api/users", json(400, '{"message":"Bad Request"}')),
    production: endpoint("/api/users", json(400, '{"message":"Bad Request"}')),
  },
  {
    id: "users-positive-id-overflow",
    group: "core",
    fixtureGroup: "staged",
    auth: "basic",
    difference: "D17",
    reference: endpoint(
      "/api/users/9223372036854775808",
      json(
        500,
        String.raw`{"message":"Error fetching Users: pq: value \"9223372036854775807\" is out of range for type integer (22003)"}`,
      ),
    ),
    production: endpoint("/api/users/9223372036854775808", invalidID),
    fixture: endpoint("/fixture/id/9223372036854775808", invalidID),
  },
  ...[
    [
      "users-update-missing-short-password",
      '{"username":"missing-user","email":"missing@example.test","password_login":true,"password":"short"}',
      400,
      '{"message":"Invalid fields: password"}',
    ],
    [
      "users-update-missing-password",
      '{"username":"missing-user","email":"missing@example.test","password_login":true}',
      404,
      '{"message":"User not found"}',
    ],
    [
      "users-update-missing-valid",
      '{"username":"missing-user","email":"missing@example.test","password_login":true,"password":"fixture-user-password"}',
      400,
      '{"message":"User(s) couldn\'t be updated. There has to be at least one active Super Admin user."}',
    ],
  ].map(([id, requestBody, status, body]): ContractCase => ({
    id: asBody<string>(id),
    group: "core",
    method: "PUT",
    auth: "basic",
    requestContentType: "application/json",
    requestBody: asBody<string>(requestBody),
    reference: endpoint("/api/users/123456789", json(asBody<number>(status), asBody<string>(body))),
    production: endpoint(
      "/api/users/123456789",
      json(asBody<number>(status), asBody<string>(body)),
    ),
  })),
  ...(["basic", "token", "bad-token"] as const).map((auth): ContractCase => ({
    id: `protected-health-${auth}`,
    group: "core",
    fixtureGroup: "staged",
    auth,
    reference: endpoint(
      "/api/health",
      auth === "bad-token" ? json(403, '{"message":"invalid API credentials"}') : ok,
    ),
    fixture: endpoint(
      "/api/health",
      auth === "bad-token" ? json(403, '{"message":"invalid API credentials"}') : ok,
    ),
    production: endpoint(
      "/api/health",
      auth === "bad-token" ? json(403, '{"message":"invalid API credentials"}') : ok,
    ),
  })),
  { id: "unknown-api", group: "core", ...same("/api/does-not-exist", notFound) },
  {
    id: "unknown-api-head",
    group: "core",
    method: "HEAD",
    ...same("/api/does-not-exist", wire(404, null, "")),
  },
  {
    id: "unknown-api-post",
    group: "core",
    method: "POST",
    ...same("/api/does-not-exist", notFound),
  },
  {
    id: "health-head",
    group: "core",
    method: "HEAD",
    ...same("/health", wire(404, "text/html; charset=UTF-8", "")),
  },
  {
    id: "health-post-html",
    group: "core",
    method: "POST",
    reference: endpoint("/health", referenceHTML),
    production: endpoint("/health", productionHTML),
    fixture: endpoint("/health", productionHTML),
  },
  {
    id: "missing-public-html",
    group: "core",
    reference: endpoint("/missing-public-page", referenceHTML),
    production: endpoint("/missing-public-page", productionHTML),
    fixture: endpoint("/missing-public-page", productionHTML),
  },
  {
    id: "missing-public-head",
    group: "core",
    method: "HEAD",
    ...same("/missing-public-page", wire(404, "text/html; charset=UTF-8", "")),
  },
  { id: "public-style", group: "core", ...same("/public/static/style.css", css) },
  ...["%73tyle.css", "style%2ecss", "/style.css"].map((spelling, index): ContractCase => ({
    id: `public-style-equivalent-${index + 1}`,
    group: "core",
    ...same(`/public/static/${spelling}`, css),
  })),
  {
    id: "missing-public-asset",
    group: "core",
    ...same("/public/static/no-such-file.css", staticMissing),
  },
  {
    id: "public-asset-head",
    group: "core",
    method: "HEAD",
    difference: "D21",
    reference: endpoint("/public/static/style.css", referenceHead),
    production: endpoint("/public/static/style.css", normalHead),
    fixture: endpoint("/public/static/style.css", normalHead),
  },
  {
    id: "public-asset-post",
    group: "core",
    method: "POST",
    difference: "D21",
    reference: endpoint("/public/static/style.css", { ...staticMethod, headers: referenceAllow }),
    production: endpoint("/public/static/style.css", { ...staticMethod, headers: normalAllow }),
    fixture: endpoint("/public/static/style.css", { ...staticMethod, headers: normalAllow }),
  },
  {
    id: "public-asset-options",
    group: "core",
    method: "OPTIONS",
    difference: "D21",
    reference: endpoint("/public/static/style.css", {
      ...wire(204, null, ""),
      headers: referenceAllow,
    }),
    production: endpoint("/public/static/style.css", {
      ...wire(204, null, ""),
      headers: normalAllow,
    }),
    fixture: endpoint("/public/static/style.css", { ...wire(204, null, ""), headers: normalAllow }),
  },
  {
    id: "missing-public-asset-head",
    group: "core",
    method: "HEAD",
    difference: "D21",
    reference: endpoint("/public/static/no-such-file.css", referenceHead),
    production: endpoint(
      "/public/static/no-such-file.css",
      wire(404, "text/plain; charset=utf-8", ""),
    ),
    fixture: endpoint(
      "/public/static/no-such-file.css",
      wire(404, "text/plain; charset=utf-8", ""),
    ),
  },
  {
    id: "public-static-dot-escape",
    group: "core",
    difference: "D18",
    reference: endpoint("/public/static/%2e%2e/style.css", staticMissing),
    production: endpoint("/public/static/%2e%2e/style.css", productionHTML),
    fixture: endpoint("/public/static/%2e%2e/style.css", productionHTML),
  },
  helper("invalid-id", "/api/lists/not-an-id", "/fixture/id/not-an-id", invalidID),
  ...["%31%32", "%2B12", "1%32", "%252B12", "%FF"].map((id, index) =>
    helper(`escaped-id-${index + 1}`, `/api/lists/${id}`, `/fixture/id/${id}`, invalidID),
  ),
  ...["%2E", "%2E%2E"].map((id, index): ContractCase => ({
    id: index === 0 ? "encoded-dot" : "encoded-dot-dot",
    group: "core",
    fixtureGroup: "staged",
    auth: "basic",
    difference: "D18",
    reference: endpoint(`/api/lists/${id}`, invalidID),
    production: endpoint(`/api/lists/${id}`, notFound),
    fixture: endpoint(`/fixture/id/${id}`, productionHTML),
  })),
  {
    id: "literal-backslash",
    group: "core",
    fixtureGroup: "staged",
    auth: "basic",
    difference: "D18",
    reference: endpoint(String.raw`/api/lists\1`, notFound),
    production: endpoint(String.raw`/api/lists\1`, json(400, '{"message":"List not found"}')),
    fixture: endpoint(String.raw`/fixture/id\12`, json(200, '{"data":12}')),
  },
  ...["%zz", "1%", "%2"].map((id, index) =>
    helper(`malformed-path-${index + 1}`, `/api/lists/${id}`, `/fixture/id/${id}`, badEscape),
  ),
  { id: "malformed-api-path", group: "core", ...same("/api/lists%zz", badEscape) },
  { id: "malformed-query", group: "core", ...same("/health?value=%zz", ok) },
  {
    ...helper(
      "invalid-field",
      "/api/lists",
      "/fixture/input",
      json(400, '{"message":"Invalid name."}'),
    ),
    method: "POST",
    requestBody: '{"name":""}',
    requestContentType: "application/json",
  },
  {
    ...helper(
      "empty-body-no-type",
      "/api/lists",
      "/fixture/input",
      json(400, '{"message":"Invalid name."}'),
    ),
    method: "POST",
  },
  {
    ...helper(
      "empty-json-body",
      "/api/lists",
      "/fixture/input",
      json(400, '{"message":"Invalid name."}'),
    ),
    method: "POST",
    requestBody: "",
    requestContentType: "application/json",
  },
  {
    ...helper(
      "unsupported-media",
      "/api/lists",
      "/fixture/input",
      json(415, '{"message":"Unsupported Media Type"}'),
    ),
    method: "POST",
    requestBody: "not JSON",
    requestContentType: "text/plain",
  },
  {
    id: "positive-id-overflow",
    group: "core",
    fixtureGroup: "staged",
    auth: "basic",
    difference: "D17",
    reference: endpoint(
      "/api/lists/9223372036854775808",
      json(
        500,
        String.raw`{"message":"Error fetching Lists: pq: value \"9223372036854775807\" is out of range for type integer (22003)"}`,
      ),
    ),
    production: endpoint("/api/lists/9223372036854775808", invalidID),
    fixture: endpoint("/fixture/id/9223372036854775808", invalidID),
  },
  {
    ...helper(
      "invalid-enum",
      "/api/lists",
      "/fixture/input",
      json(400, '{"message":"Invalid fields: type"}'),
    ),
    method: "POST",
    requestBody: '{"name":"ok","type":"bad"}',
    requestContentType: "application/json",
  },
  {
    ...helper(
      "malformed-json",
      "/api/lists",
      "/fixture/input",
      json(400, '{"message":"Bad Request"}'),
    ),
    method: "POST",
    requestBody: "{",
    requestContentType: "application/json",
  },
  {
    ...helper("api-method-mismatch", "/api/lists/not-an-id", "/api/health", notFound),
    method: "POST",
  },
  {
    id: "probe-entities",
    group: "probe",
    fixture: endpoint("/fixture/probe", {
      status: 200,
      contentType: "application/json",
      body: {
        kind: "json",
        value: {
          data: {
            id: "<id:entity>",
            owner_id: "<id:entity>",
            other_id: "<id:other>",
            created_at: "<timestamp:created>",
            created_copy: "<timestamp:created>",
            updated_at: "<timestamp:updated>",
            label: "synthetic 101",
            fixed: { id: 77 },
          },
        },
        volatile,
      },
    }),
  },
  {
    id: "probe-entity-reference",
    group: "probe",
    fixture: endpoint("/fixture/probe/reference", {
      status: 200,
      contentType: "application/json",
      body: {
        kind: "json",
        value: { data: { id: "<id:entity>" } },
        volatile: [{ path: ["data", "id"], kind: "id", bind: "entity", requireBound: true }],
      },
    }),
  },
]);
