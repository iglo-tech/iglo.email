// Adapted from listmonk static/admin/build.mjs at 6fcd95f; only v1 assets are built.
import { createHash } from "node:crypto";
import { must } from "@/invariant";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { buildInbox } from "@/../scripts/inbox-build";

const root = resolve(import.meta.dir, "..");
const destination = join(root, "dist/assets");
const admin = join(destination, "admin");
const pub = join(destination, "public");
await rm(destination, { recursive: true, force: true });
await mkdir(admin, { recursive: true });
await mkdir(pub, { recursive: true });
await cp(join(root, "assets/admin/static"), admin, { recursive: true });
await cp(join(root, "assets/public/static"), pub, { recursive: true });
for (const name of ["style.css", "favicon.png"]) {
  await cp(join(pub, name), join(admin, "auth", name));
}
for (const name of ["style.css", "richtext.css"]) {
  await cp(join(root, "assets/admin/css", name), join(admin, name));
}
await cp(join(root, "node_modules/@knadh/oat/oat.min.css"), join(admin, "oat.min.css"));

const jsRoot = join(root, "assets/admin/js");
// Every per-view module under views/ is an entry point, as in upstream's build.
const views = (await readdir(join(jsRoot, "views")))
  .filter((name) => name.endsWith(".js"))
  .map((name) => join("views", name));
const built = await Bun.build({
  entrypoints: ["boot.js", "main.js", "code-editor.js", "richtext-editor.js", ...views].map(
    (name) => join(jsRoot, name),
  ),
  outdir: join(admin, "js"),
  root: jsRoot,
  target: "browser",
  format: "esm",
  splitting: true,
  minify: true,
  naming: { entry: "[dir]/[name].[ext]", chunk: "chunks/[name]-[hash].[ext]" },
});
if (!built.success) {
  throw new AggregateError(built.logs, "Browser asset build failed");
}

const inboxPackages = await buildInbox(
  join(destination, "inbox"),
  join(destination, "inbox-fixed"),
);

// Bundle project, vendored-source and npm licenses alongside executable assets.
const packages = [
  "saxes",
  "liquidjs",
  "postal-mime",
  "imapflow",
  "nodemailer",
  "qrcode",
  "@alpinejs/csp",
  "@knadh/oat",
  "@codemirror/commands",
  "@codemirror/lang-css",
  "@codemirror/lang-html",
  "@codemirror/lang-javascript",
  "@codemirror/lang-markdown",
  "@codemirror/language",
  "@codemirror/search",
  "@codemirror/state",
  "@codemirror/view",
  "@lezer/highlight",
  "chart.js",
  "squire-rte",
  // Its stylesheet carries Tailwind's reset.
  "tailwindcss",
  ...inboxPackages,
].map((name) => ({ name, parent: root }));
const seen = new Set<string>();
const licenseDir = join(admin, "licenses");
await mkdir(licenseDir, { recursive: true });
await cp(join(root, "LICENSE"), join(licenseDir, "listmonk-AGPL-3.0.txt"));
await cp(
  join(root, "assets/licenses/fsegurai-codemirror-themes-MIT.txt"),
  join(licenseDir, "fsegurai-codemirror-themes-MIT.txt"),
);
await cp(join(root, "assets/licenses/go-1.27.2-BSD.txt"), join(licenseDir, "go-1.27.2-BSD.txt"));
await cp(
  join(root, "assets/licenses/gdgvda-cron-0.7.0-MIT.txt"),
  join(licenseDir, "gdgvda-cron-0.7.0-MIT.txt"),
);
await cp(
  join(root, "assets/licenses/unicode-17.0.0-3.0.txt"),
  join(licenseDir, "unicode-17.0.0-3.0.txt"),
);
// The inbox app is adapted from these two projects (D208).
for (const name of ["agentic-inbox-Apache-2.0.txt", "mailflare-AGPL-3.0.txt"]) {
  await cp(join(root, "assets/licenses", name), join(licenseDir, name));
}
for (let index = 0; index < packages.length; index++) {
  const { name, parent } = must(packages[index], "package");
  let base = parent;
  while (base !== root && !existsSync(join(base, "node_modules", name, "package.json"))) {
    base = dirname(base);
  }
  const directory = join(base, "node_modules", name);
  if (seen.has(directory)) {
    continue;
  }
  seen.add(directory);
  const info = JSON.parse(await readFile(join(directory, "package.json"), "utf-8")) as {
    version: string;
    dependencies?: Record<string, string>;
  };
  packages.push(
    ...Object.keys(info.dependencies ?? {}).map((dependency) => ({
      name: dependency,
      parent: directory,
    })),
  );
  const files = (await readdir(directory))
    .filter((file) => /^(licen[sc]e|copying)([.-].*)?$/i.test(file))
    .sort();
  const license =
    name === "saxes" && info.version === "6.0.0"
      ? join(root, "assets/licenses/saxes-6.0.0-ISC.txt")
      : name === "@alpinejs/csp"
        ? join(root, "assets/licenses/alpinejs-LICENSE.txt")
        : files[0]
          ? join(directory, files[0])
          : undefined;
  if (!license) {
    throw new Error(`Missing license file for ${name}@${info.version}`);
  }
  await cp(license, join(licenseDir, `${name.replaceAll("/", "_")}@${info.version}.txt`));
}

async function files(directory: string): Promise<Array<string>> {
  const result: Array<string> = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      result.push(...(await files(path)));
    } else if (entry.isFile()) {
      result.push(path);
    } else {
      throw new Error(`Unexpected asset entry: ${path}`);
    }
  }
  return result.sort();
}
const mime = new Map([
  [".css", "text/css; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".woff2", "font/woff2"],
  [".txt", "text/plain; charset=utf-8"],
  [".html", "text/html; charset=utf-8"],
  [".webmanifest", "application/manifest+json"],
]);
/** Fetched on every first visit, so worth sending compressed. */
const compressed = new Set([".css", ".js", ".svg", ".html"]);
const paths = await files(destination);
const version = createHash("sha256");
const imports: Array<string> = [];
const entries: Array<string> = [];
for (let index = 0; index < paths.length; index++) {
  const path = must(paths[index], "asset path");
  const name = relative(destination, path).replaceAll("\\", "/");
  const type = mime.get(extname(name));
  if (!type) {
    throw new Error(`Unsupported asset type: ${name}`);
  }
  const text = await readFile(path);
  version.update(name).update("\0").update(text).update("\0");
  imports.push(
    `// @ts-ignore Generated Bun file import.\nimport a${index} from ${JSON.stringify(`@/../dist/assets/${name}`)} with { type: "file" };`,
  );
  const packed = compressed.has(extname(name)) ? Bun.gzipSync(text, { level: 9 }) : text;
  const isSmaller = packed.byteLength < text.byteLength;
  if (isSmaller) {
    await writeFile(`${path}.gz`, packed);
    imports.push(
      `// @ts-ignore Generated Bun file import.\nimport z${index} from ${JSON.stringify(`@/../dist/assets/${name}.gz`)} with { type: "file" };`,
    );
  }
  const slash = name.indexOf("/");
  const area = name.slice(0, slash);
  const prefix = area === "admin" || area === "inbox" ? "/_" : "";
  const url = `${prefix}/${area}/static/${name.slice(slash + 1)}`;
  entries.push(
    `  ${JSON.stringify(url)}: Object.freeze({ path: a${index}, type: ${JSON.stringify(type)}${isSmaller ? `, gzip: z${index}` : ""} }),`,
  );
}
const manifest = `// Generated by scripts/assets-build.ts. Do not edit.\n${imports.join("\n")}\nexport const assetVersion = ${JSON.stringify(version.digest("hex").slice(0, 10))};\nexport const assets: Readonly<Record<string, { readonly path: string; readonly type: string; readonly gzip?: string }>> = Object.freeze({\n${entries.join("\n")}\n});\n`;
await writeFile(join(root, "src/server/asset-manifest.ts"), manifest);
console.log(`Built ${paths.length} embedded browser assets`);

const { generateTemplateReference } = await import("./generate-template-reference");
await generateTemplateReference();
