// Builds the inbox app (web/inbox, D208) into the embedded assets: hashed scripts, styles and icons,
// and the page, manifest and service worker at fixed names. Called by scripts/assets-build.ts.
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, parse, resolve } from "node:path";
import tailwind from "bun-plugin-tailwind";
import { must } from "@/invariant";

const source = resolve(import.meta.dir, "../web/inbox");
const publicPath = "/_/inbox/static/";

async function bundle(entrypoint: string, options: Partial<Bun.BuildConfig>) {
  const built = await Bun.build({
    target: "browser",
    format: "esm",
    minify: true,
    define: { "process.env.NODE_ENV": '"production"' },
    ...options,
    entrypoints: [join(source, entrypoint)],
  });
  if (!built.success) {
    throw new AggregateError(built.logs, `Building web/inbox/${entrypoint} failed`);
  }
  return built;
}

/**
 * Kumo's colors use light-dark(), which Safari has since 17.5. Two variables do the same: one of
 * them is always empty and the other invalid, so its fallback counts.
 */
export function withoutLightDark(css: string): string {
  const MARK = "light-dark(";
  let result = "";
  let rest = css;
  while (rest.includes(MARK)) {
    const start = rest.indexOf(MARK);
    let position = start + MARK.length;
    let depth = 1;
    let comma = -1;
    while (depth > 0 && position < rest.length) {
      const character = rest[position];
      depth += character === "(" ? 1 : character === ")" ? -1 : 0;
      if (character === "," && depth === 1 && comma < 0) {
        comma = position;
      }
      position++;
    }
    const light = rest.slice(start + MARK.length, comma);
    const dark = rest.slice(comma + 1, position - 1);
    result += `${rest.slice(0, start)}var(--if-light,${light}) var(--if-dark,${dark})`;
    rest = rest.slice(position);
  }
  return `:root{--if-light:initial;--if-dark: }@media (prefers-color-scheme:dark){:root{--if-light: ;--if-dark:initial}}${result}${rest}`;
}

/** Copies the icons under names that change with their contents, and returns those names. */
async function icons(destination: string): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  for (const file of (await readdir(join(source, "icons"))).sort()) {
    const { name, ext } = parse(file);
    const hash = Bun.hash(await readFile(join(source, "icons", file))).toString(36);
    const hashed = `${name}-${hash}${ext}`;
    names.set(name, publicPath + hashed);
    await cp(join(source, "icons", file), join(destination, hashed));
  }
  return names;
}

/**
 * Builds the public files into `destination` and the ones with an address and headers of their own
 * (the page, its manifest and the service worker) into `fixed`. Returns the npm packages whose code the bundles contain. */
export async function buildInbox(destination: string, fixed: string): Promise<Array<string>> {
  await mkdir(destination, { recursive: true });
  await mkdir(fixed, { recursive: true });
  const naming = "[name]-[hash].[ext]";
  const app = await bundle("main.tsx", {
    outdir: destination,
    publicPath,
    splitting: true,
    minChunkSize: 16_384,
    reactCompiler: true,
    plugins: [tailwind],
    metafile: true,
    naming: { entry: naming, chunk: naming, asset: naming },
  });
  const output = (kind: string, extension: string) =>
    publicPath +
    parse(
      must(
        app.outputs.find((item) => item.kind === kind && item.path.endsWith(extension)),
        `inbox ${extension} output`,
      ).path,
    ).base;
  const sheet = must(
    app.outputs.find((item) => item.kind === "asset" && item.path.endsWith(".css")),
    "inbox stylesheet",
  );
  const css = withoutLightDark(await sheet.text());
  await rm(sheet.path);
  const style = `main-${Bun.hash(css).toString(36)}.css`;
  await writeFile(join(destination, style), css);
  const icon = await icons(destination);
  const iconUrl = (name: string) => must(icon.get(name), `inbox icon ${name}`);

  await bundle("worker/sw.ts", {
    outdir: fixed,
    naming: "sw.js",
    format: "iife",
    define: {
      ICON_URL: JSON.stringify(iconUrl("icon-192")),
      BADGE_URL: JSON.stringify(iconUrl("badge-96")),
    },
  });

  const manifest = {
    // Keep existing installations when the launch URL changes.
    id: "/_/inbox/",
    name: "iglo.email inbox",
    short_name: "Inbox",
    description: "Your business email",
    lang: "en",
    start_url: "/_/inbox",
    // The sign-in page is outside /_/inbox/ and must stay in the installed app.
    scope: "/_/",
    display: "standalone",
    background_color: "#ffffff",
    theme_color: "#ffffff",
    icons: [
      { src: iconUrl("icon-192"), sizes: "192x192", type: "image/png" },
      { src: iconUrl("icon-512"), sizes: "512x512", type: "image/png" },
      {
        src: iconUrl("icon-maskable-512"),
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
    ],
  };
  await writeFile(join(fixed, "manifest.webmanifest"), JSON.stringify(manifest));

  const page = await readFile(join(source, "index.html"), "utf-8");
  const values = new Map(
    Object.entries({
      SCRIPT: output("entry-point", ".js"),
      STYLE: publicPath + style,
      ICON: iconUrl("icon-192"),
      APPLE_ICON: iconUrl("apple-touch-icon"),
    }),
  );
  await writeFile(
    join(fixed, "index.html"),
    page.replaceAll(/%([A-Z_]+)%/g, (_, name: string) => must(values.get(name), `%${name}%`)),
  );

  const packages = Object.keys(must(app.metafile, "inbox metafile").inputs)
    .map((path) => /.*node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(path)?.[1])
    .filter((name) => name !== undefined);
  return [...new Set(packages)].sort();
}
