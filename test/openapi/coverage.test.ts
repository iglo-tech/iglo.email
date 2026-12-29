// The document against the production composition: `bun run check` fails on a route it lacks.
import { registerLegacyPrimary } from "@/test/projects/legacy";
import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildDocument } from "@/openapi/document";
import { differences } from "@/openapi/differences";
import { excluded } from "@/openapi/excluded";
import { validate } from "@/test/openapi/schema";
import type { Document, Schema } from "@/test/openapi/schema";
import { asBody } from "@/test/read-body";

const areas = async () => {
  const text = await readFile(join(repository, "docs/design/07-api-and-ui.md"), "utf-8");
  const table = text.slice(
    text.indexOf("Deliberate differences:"),
    text.indexOf("## New endpoints"),
  );
  return table
    .split("\n")
    .filter((line) => line.startsWith("| "))
    .map((line) => line.split(" | ", 1)[0]!.slice(2).trim())
    .filter((area) => area !== "Area" && !/^-+$/.test(area));
};

const repository = resolve(import.meta.dir, "../..");
const document = asBody<Document>(JSON.parse(buildDocument()));
const methods = new Set(["get", "post", "put", "patch", "delete"]);
const documented = Object.entries(document.paths).flatMap(([path, item]) =>
  Object.keys(item)
    .filter((method) => methods.has(method))
    .map((method) => `${method.toUpperCase()} ${path.replaceAll(/\{(\w+)\}/g, ":$1")}`),
);
const skipped = excluded.flatMap(({ routes }) => routes);
const exact = skipped.filter((route) => !route.endsWith("/*"));
const prefixes = skipped.filter((route) => route.endsWith("/*")).map((route) => route.slice(0, -1));

async function registered(): Promise<Array<string>> {
  const directory = await mkdtemp(join(tmpdir(), "iglo-openapi-routes-"));
  try {
    registerLegacyPrimary(join(directory, "data"));
    const child = Bun.spawn(
      ["bun", "test/openapi/routes-entry.ts", "--data-dir", join(directory, "data")],
      { cwd: repository, stdout: "pipe", stderr: "pipe" },
    );
    const [text, errors, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (code !== 0) {
      throw new Error(`Route listing failed: ${errors}`);
    }
    return asBody<Array<{ method: string; path: string }>>(JSON.parse(text)).map(
      ({ method, path }) => `${method} ${path}`,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const routes = await registered();

describe("coverage", () => {
  test("the router is the production composition", () => {
    expect(routes.length).toBeGreaterThan(200);
    expect(routes).toContain("GET /api/openapi.json");
  });
  test("every route is documented or excluded", () => {
    const known = new Set([...documented, ...exact]);
    expect(routes.filter((route) => !known.has(route))).toEqual([]);
  });
  test("the document names no route that does not exist", () => {
    const real = new Set(routes);
    expect(documented.filter((route) => !real.has(route))).toEqual([]);
  });
  test("every exclusion names a route that exists, with a reason", () => {
    const real = new Set(routes);
    expect(exact.filter((route) => !real.has(route))).toEqual([]);
    for (const { reason } of excluded) {
      expect(reason.length).toBeGreaterThan(10);
    }
  });
  test("a route is never both documented and excluded", () => {
    const listed = new Set(documented);
    expect(exact.filter((route) => listed.has(route))).toEqual([]);
  });
  test("excluded prefixes are served outside the router", () => {
    expect(
      routes.filter((route) => prefixes.some((prefix) => route.split(" ")[1]!.startsWith(prefix))),
    ).toEqual([]);
  });
  test("every JSON API route is documented, not excluded", () => {
    expect(exact.filter((route) => / \/(api|webhooks|health)\b/.test(route))).toEqual([]);
  });
});

describe("document", () => {
  const operations = Object.entries(document.paths).flatMap(([path, item]) =>
    Object.entries(item).map(([method, operation]) => ({ path, method, operation })),
  );

  test("is OpenAPI 3.1 with the size the design states", () => {
    expect(document.openapi).toBe("3.1.0");
    // D168: a guard against runaway growth (an inlined `$ref`, a duplicated schema), not a client
    // budget; 384 KiB leaves room for about a hundred more operations at today's ~1 KB each.
    expect(Buffer.byteLength(buildDocument())).toBeLessThan(384 * 1024);
  });
  test("is the same on every build and names no instance", () => {
    expect(buildDocument()).toBe(buildDocument());
    expect(document.servers).toEqual([{ url: "/" }]);
  });
  test("operation IDs are unique", () => {
    const ids = operations.map(({ operation }) => asBody<string>(operation.operationId));
    expect(new Set(ids).size).toBe(ids.length);
  });
  test("each path parameter is declared", () => {
    for (const { path, operation } of operations) {
      const declared = asBody<Array<{ in: string; name: string }>>(operation.parameters)
        .filter((parameter) => parameter.in === "path")
        .map((parameter) => parameter.name);
      expect(declared).toEqual([...path.matchAll(/\{(\w+)\}/g)].map(([, name]) => name!));
    }
  });
  test("each operation answers with the error envelope by default", () => {
    for (const { operation } of operations) {
      expect(operation.responses.default).toEqual({ $ref: "#/components/responses/Error" });
    }
  });
  test("every reference resolves and each schema is used", () => {
    const text = JSON.stringify(document);
    const names = new Set([...text.matchAll(/#\/components\/schemas\/(\w+)/g)].map(([, n]) => n!));
    expect([...names].filter((name) => !document.components.schemas[name])).toEqual([]);
    expect(Object.keys(document.components.schemas).filter((name) => !names.has(name))).toEqual([]);
  });
  test("every schema compiles under the fail-closed validator", () => {
    for (const name of Object.keys(document.components.schemas)) {
      expect(() =>
        validate(document, { $ref: `#/components/schemas/${name}` }, null),
      ).not.toThrow();
    }
  });
  test("the error envelope is a message and a code from the enum", () => {
    const envelope = { $ref: "#/components/schemas/Error" };
    expect(validate(document, envelope, { message: "x", code: "not_found" })).toEqual([]);
    expect(validate(document, envelope, { message: "x" })).not.toEqual([]);
    expect(validate(document, envelope, { message: "x", code: "nope" })).not.toEqual([]);
    expect(validate(document, envelope, { message: "x", code: 1 })).not.toEqual([]);
  });
  test("a response names the codes its status can send, and a 409 may name a conflict", () => {
    const operation = document.paths["/api/subscriber-events"]!.post;
    expect(operation.responses[409]).toEqual({ $ref: "#/components/responses/Error409" });
    const named = (status: number) =>
      asBody<Schema>(
        document.components.responses[`Error${status}`].content["application/json"].schema,
      );
    const conflict = named(409);
    expect(
      validate(document, conflict, {
        message: "E-mail already exists.",
        code: "email_conflict",
        conflict: { external_id: null },
      }),
    ).toEqual([]);
    expect(validate(document, conflict, { message: "x", code: "not_found" })).not.toEqual([]);
    const missing = named(404);
    expect(validate(document, missing, { message: "x", code: "email_conflict" })).not.toEqual([]);
    expect(validate(document, missing, { message: "x", code: "not_found" })).toEqual([]);
  });
  test("an analytics read names its refusals, and each carries the code of its status", () => {
    const paths = document.paths;
    const responses = document.components.responses;
    const schemaOf = (status: number) =>
      asBody<Schema>(responses[`Error${status}`].content["application/json"].schema);
    const read = paths["/api/sends/analytics"]!.get;
    expect(read.responses[422]).toEqual({ $ref: "#/components/responses/Error422" });
    expect(read.responses[499]).toEqual({ $ref: "#/components/responses/Error499" });
    expect(validate(document, schemaOf(422), { message: "x", code: "result_too_large" })).toEqual(
      [],
    );
    expect(validate(document, schemaOf(422), { message: "x", code: "error" })).not.toEqual([]);
    expect(validate(document, schemaOf(499), { message: "x", code: "client_closed" })).toEqual([]);
  });
  test("a bad ID in a subscriber route is documented as a 400 not_found", () => {
    const paths = document.paths;
    expect(paths["/api/subscribers/{id}"]!.put.responses[400]).toEqual({
      $ref: "#/components/responses/Error400",
    });
    const schema = asBody<Schema>(
      document.components.responses.Error400.content["application/json"].schema,
    );
    expect(validate(document, schema, { message: "x", code: "not_found" })).toEqual([]);
  });
});

describe("deliberate differences", () => {
  test("every row of 07 is in the document", async () => {
    const shown = asBody<Array<{ area: string }>>(document["x-deliberate-differences"]).map(
      ({ area }) => area,
    );
    expect(shown.sort()).toEqual((await areas()).sort());
  });
  test("each named operation selector matches something", () => {
    const named = new Set(
      Object.values(document.paths).flatMap((item) =>
        Object.values(item).flatMap((operation) =>
          asBody<Array<string>>(operation["x-differences"] ?? []),
        ),
      ),
    );
    for (const { area, applies } of differences) {
      if (applies.length) {
        expect([area, named.has(area)]).toEqual([area, true]);
      }
    }
  });
});
