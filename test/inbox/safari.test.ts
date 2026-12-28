// The inbox app promises iOS 16.4, the first version with web push (docs/design/16-inbox.md, section
// 8). These read the built bundles, dependencies included, and look for what that Safari lacks.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import compat from "@mdn/browser-compat-data" with { type: "json" };
import type { CompatStatement, SimpleSupportStatement } from "@mdn/browser-compat-data";
import { parse } from "acorn";
import type { Node } from "acorn";
import { assets } from "@/server/asset-manifest";

const OLDEST = [16, 4];
const files = (extension: string) =>
  Object.entries(assets).flatMap(([route, asset]) =>
    route.startsWith("/_/inbox/") && route.endsWith(extension)
      ? [{ route, text: readFileSync(asset.path, "utf-8") }]
      : [],
  );

function isThere({
  version_added: added,
  version_removed: removed,
  flags,
  prefix,
  alternative_name,
}: SimpleSupportStatement) {
  if (
    typeof added !== "string" ||
    added === "preview" ||
    removed ||
    flags ||
    prefix ||
    alternative_name
  ) {
    return false;
  }
  const [major = 0, minor = 0] = added.replace("≤", "").split(".").map(Number);
  return major < (OLDEST[0] ?? 0) || (major === OLDEST[0] && minor <= (OLDEST[1] ?? 0));
}

/** A built-in in the data, whose other keys are its members. */
interface Tree {
  readonly __compat?: CompatStatement;
}

const isTree = (value: unknown): value is Tree => typeof value === "object" && value !== null;

const isSupported = ({ __compat }: Tree): boolean =>
  !__compat || [__compat.support.safari_ios ?? []].flat().some(isThere);

/** Built-ins by how they are written: `URL.parse` and globals in full, methods by their name alone. */
function newBuiltIns() {
  const full = new Set<string>();
  const missing = new Set<string>();
  const present = new Set<string>();
  const visit = (owner: string, item: Tree) => {
    if (!isSupported(item)) {
      full.add(owner);
    }
    for (const [key, member] of Object.entries(item)) {
      if (isTree(member) && key !== "__compat" && !key.endsWith("_event") && /^\w+$/.test(key)) {
        const name = key.replace(/_static$/, "");
        if (isSupported(member)) {
          present.add(name);
        } else {
          full.add(`${owner}.${name}`);
          missing.add(name);
        }
      }
    }
  };
  for (const tree of [compat.api, compat.javascript.builtins ?? {}]) {
    for (const [owner, item] of Object.entries(tree)) {
      if (isTree(item)) {
        visit(owner, item);
      }
    }
  }
  return { full, methods: missing.difference(present) };
}

const isNode = (value: unknown): value is Node & Record<string, unknown> =>
  typeof value === "object" && value !== null && "type" in value;

interface Names {
  /** `name`, `.name` and `Owner.name` of everything that is called or constructed. */
  readonly called: Set<string>;
  /** Methods and properties the scripts define themselves, so a call may well mean those. */
  readonly defined: Set<string>;
}

const nameOf = (node: unknown) =>
  isNode(node) && node.type === "Identifier" ? String(node["name"]) : undefined;

function read(text: string, sourceType: "module" | "script", { called, defined }: Names): void {
  // Newer syntax, such as the `v` flag of a regular expression, fails to parse.
  const waiting: Array<unknown> = [parse(text, { ecmaVersion: 2022, sourceType })];
  while (waiting.length > 0) {
    const node = waiting.pop();
    if (Array.isArray(node)) {
      waiting.push(...node);
    } else if (isNode(node)) {
      const callee =
        node.type === "CallExpression" || node.type === "NewExpression"
          ? node["callee"]
          : undefined;
      const name = nameOf(callee);
      if (name) {
        called.add(name);
      } else if (isNode(callee) && callee.type === "MemberExpression" && !callee["computed"]) {
        const method = nameOf(callee["property"]);
        called.add(`.${method}`).add(`${nameOf(callee["object"])}.${method}`);
      }
      const target = isNode(node["left"]) ? node["left"]["property"] : node["key"];
      const isDefinition = ["Property", "MethodDefinition", "AssignmentExpression"].includes(
        node.type,
      );
      defined.add((isDefinition && nameOf(target)) || "");
      waiting.push(...Object.values(node).filter((value) => typeof value === "object"));
    }
  }
}

/** Newer built-ins that dependencies use only after looking whether they are there. */
const CHECKED = new Set([
  // Floating UI: `typeof element.checkVisibility === "function"`.
  ".checkVisibility",
  // ProseMirror: `if (document.caretPositionFromPoint)`, `if (!selection.getComposedRanges)`.
  ".caretPositionFromPoint",
  ".getComposedRanges",
  // ProseMirror and DOMPurify: only with `window.trustedTypes`.
  ".createPolicy",
  ".getAttributeType",
  // React: only for its <ViewTransition>, which the app doesn't use.
  ".skipTransition",
  ".startViewTransition",
]);

test("no script needs a built-in or syntax newer than Safari 16.4", () => {
  const { full, methods } = newBuiltIns();
  const scripts = files(".js");
  expect(scripts.length).toBeGreaterThan(3);
  const names: Names = { called: new Set(), defined: new Set() };
  for (const { route, text } of scripts) {
    read(text, route.endsWith("/sw.js") ? "script" : "module", names);
  }
  const found = [...names.called].filter((name) =>
    name.startsWith(".")
      ? methods.has(name.slice(1)) && !names.defined.has(name.slice(1))
      : // Shorter names are the minifier's.
        name.length > 3 && full.has(name),
  );
  expect(found.filter((name) => !CHECKED.has(name)).toSorted()).toEqual([]);
});

test("no style needs light-dark(), which Safari has since 17.5", () => {
  const styles = files(".css");
  expect(styles).toHaveLength(1);
  expect(styles[0]?.text).not.toContain("light-dark(");
});
