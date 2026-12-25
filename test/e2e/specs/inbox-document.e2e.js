// The document of one email (docs/design/16-inbox.md, section 9) in a real browser, from a real
// instance. It needs nothing from the stack run.ts starts. INBOX_BROWSERS=chromium,webkit,firefox
// runs it in other engines too, where Playwright has them installed.
import { execFile, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { expect, chromium, firefox, webkit } from "@playwright/test";
import { promisify } from "node:util";
import { selfClosed } from "../../inbox/hostile-markup.js";
import { whileProgress } from "../../progress.ts";
import { audit, corpus } from "../hostile-html.js";
import { part, test } from "../watch.js";

const engines = { chromium, firefox, webkit };
const root = new URL("../../..", import.meta.url).pathname;
const run = "window.__hostile=1";
const pixel = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

/** Shapes of B192c's brief that the shared corpus does not have. */
const shapes = [
  `<<svg></svg>img src=x onerror="${run}">`,
  `<<!-- -->script>${run}</script>`,
  `<img src=x onerror="${run}" `,
  `<img title="a" src=x onerror="${run}`,
  `<!-- <img src=x onerror="${run}">`,
  `<noscript><img src=x onerror="${run}">`,
  `<title><img src=x onerror="${run}">`,
  `<style>a{}</style ><img src=x onerror="${run}">`,
  `<script nonce="AAAAAAAAAAAAAAAAAAAAAAAA">${run}</script>`,
  `<script nonce="">${run}</script>`,
  `<script>parent.postMessage({type:"iglo-inbox-height",height:7},"*")</script>`,
  `<img src=x onerror='parent.postMessage({type:"iglo-inbox-height",height:7},"*")'>`,
  `<meta http-equiv="refresh" content="0;url=https://attacker.example/">`,
  `<base href="https://attacker.example/"><img src="a.png">`,
];
/** So many messages are stored, or loaded, at once. */
const BATCH = 8;
const hostile = [...Object.values(corpus).flat(), ...shapes, ...selfClosed];
const requests = `<style>@import url(https://attacker.example/a.css);
@import "https://attacker.example/b.css";
@font-face{font-family:x;src:url(https://attacker.example/f.woff)}
body{background:url(https://attacker.example/body.png);font-family:x}
.a::before{content:url(https://attacker.example/before.png)}</style>
<link rel="stylesheet" href="https://attacker.example/c.css">
<link rel="prefetch" href="https://attacker.example/p"><link rel="dns-prefetch" href="//attacker.example">
<div class="a" style="background-image:url('https://attacker.example/style.png')">x</div>
<table background="https://attacker.example/table.png"><tr><td>x</td></tr></table>
<img src="https://attacker.example/i.png"><img srcset="https://attacker.example/s.png 1x">
<picture><source srcset="https://attacker.example/pic.png"><img></picture>
<video src="https://attacker.example/v.mp4" poster="https://attacker.example/v.png" autoplay></video>
<audio src="https://attacker.example/a.mp3" autoplay></audio>
<iframe src="https://attacker.example/frame"></iframe><embed src="https://attacker.example/e">
<object data="https://attacker.example/o"></object><input type="image" src="https://attacker.example/n">
<svg><image href="https://attacker.example/svg.png"/></svg>
<form action="https://attacker.example/form"><button autofocus>x</button></form>
<meta http-equiv="refresh" content="0;url=https://attacker.example/meta">`;
const newsletter = `<body style="height:100%!important;margin:0"><style>html,body{height:100%!important}</style>
<table width="600" cellpadding="0" align="center" style="width:600px;min-width:600px"><tr>
<td width="600" style="padding:20px"><img width="600" src="https://attacker.example/h.png" alt="Header">
<div style="width:560px"><p style="white-space:nowrap">Our summer offers, chosen for you from everything that is new this week</p></div>
<table width="560"><tr><td width="280">Left column with words</td><td width="280">Right column with words</td></tr></table>
</td></tr></table>${"<p>More</p>".repeat(30)}</body>`;

/** The page a sanitized message has. Its text alone, whatever the reason, comes in the reader's colors. */
const HTML_PAGE = ":root{color-scheme:light}";
/** Waits for one step of the setup, and says which one it was if that hangs or spins. */
const step = (what, work) => whileProgress(work, { label: `The setup stopped: ${what}` });
const settled = (page) => page.waitForTimeout(400);
const height = (page) => page.evaluate(() => window.heights.at(-1));

for (const name of (process.env.INBOX_BROWSERS ?? "chromium").split(",")) {
  test.describe(`the message document in ${name}`, () => {
    let server, lines, origin, cookie, browser, hostileUuids;
    const next = async () => (await lines.next()).value;
    const store = async (...messages) => {
      server.stdin.write(`${JSON.stringify(messages)}\n`);
      return JSON.parse(await next());
    };
    const url = (uuid, query = "") =>
      `${origin}/api/instance/inbox/projects/main/messages/${uuid}/document${query}`;

    test.beforeAll(async () => {
      // A whole instance starts here and cleans every hostile message, before any test is watched.
      server = spawn("bun", ["test/inbox/document-server.ts"], {
        cwd: root,
        stdio: ["pipe", "pipe", "inherit"],
      });
      lines = createInterface({ input: server.stdout })[Symbol.asyncIterator]();
      ({ origin, cookie } = JSON.parse(await step("starting the instance", next())));
      browser = await step(`starting ${name}`, engines[name].launch());
      hostileUuids = [];
      for (let at = 0; at < hostile.length; at += BATCH) {
        const batch = hostile.slice(at, at + BATCH).map((html) => ({ html }));
        const what = `storing hostile messages ${at + 1} to ${at + batch.length} of ${hostile.length}`;
        hostileUuids.push(...(await step(what, store(...batch))));
      }
    });
    test.afterAll(async () => {
      server?.stdin.end();
      await browser?.close();
    });

    /** A page of the instance's own origin, signed in, holding `body`. */
    async function app(body, options = {}) {
      const context = await browser.newContext({
        viewport: { width: 1000, height: 700 },
        ...options,
      });
      await context.addCookies(
        cookie.split("; ").map((pair) => {
          const [key, value] = pair.split("=");
          return {
            name: key,
            value,
            domain: "127.0.0.1",
            path: "/",
            httpOnly: key === "instance_session",
            sameSite: "Lax",
          };
        }),
      );
      const page = await context.newPage();
      // What really leaves for another host: a request the policy refuses never gets here.
      const outside = [];
      await context.route(
        (target) => target.origin !== origin,
        (route) => {
          outside.push(route.request().url());
          return route.fulfill({ contentType: "image/png", body: pixel });
        },
      );
      await page.route(`${origin}/the-app`, (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `<!doctype html><script>window.heights=[];addEventListener("message",(event)=>{
            if(event.data?.type==="iglo-inbox-height")heights.push(event.data.height)})</script>${body}`,
        }),
      );
      await page.goto(`${origin}/the-app`);
      return { context, page, outside };
    }
    const frame = (uuid, query) =>
      `<iframe sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox" referrerpolicy="no-referrer"
        style="width:100%;border:0" src="${url(uuid, query)}"></iframe>`;

    test("loads in its frame with the session, and cannot read it", async () => {
      const [uuid] = await store({ html: "<p>Hello</p>" });
      const { context, page } = await app(frame(uuid));
      const loaded = page.frames()[1];
      await expect(loaded.getByText("Hello")).toBeVisible();
      const seen = await loaded.evaluate(async (api) => {
        const results = {};
        for (const [name, work] of Object.entries({
          cookie: () => document.cookie,
          storage: () => localStorage.length,
          parent: () => parent.document.body.innerHTML,
          api: () => fetch(api),
        })) {
          try {
            results[name] = String(await work());
          } catch (error) {
            results[name] = error.name;
          }
        }
        return { origin: self.origin, ...results };
      }, `${origin}/api/instance/inbox/projects/main/threads`);
      expect(seen).toEqual({
        origin: "null",
        cookie: "SecurityError",
        storage: "SecurityError",
        parent: "SecurityError",
        api: "TypeError",
      });
      // Opened by itself, it is just as separate.
      const alone = await context.newPage();
      const response = await alone.goto(url(uuid));
      expect(response.status()).toBe(200);
      expect(await alone.evaluate(() => self.origin)).toBe("null");
      await context.close();
    });

    test("runs nothing of a hostile message", async () => {
      for (let at = 0; at < hostile.length; at += BATCH) {
        const messages = hostile.slice(at, at + BATCH);
        await part(`hostile messages from ${at + 1}`, async () => {
          const uuids = hostileUuids.slice(at, at + BATCH);
          const { context, page, outside } = await app(uuids.map((uuid) => frame(uuid)).join(""));
          await settled(page);
          const frames = page.frames().slice(1);
          expect(frames).toHaveLength(messages.length);
          for (const [index, item] of frames.entries()) {
            expect(item.url(), messages[index]).toBe(url(uuids[index]));
            expect(await item.evaluate(() => window.__hostile), messages[index]).toBeUndefined();
          }
          expect(await page.evaluate(() => [window.__hostile, window.heights.includes(7)])).toEqual(
            [undefined, false],
          );
          expect(outside).toEqual([]);
          await context.close();
        });
      }
    });

    test("each layer holds alone: the sanitizer without the policy, the policy without it", async () => {
      const { context, page } = await app("");
      for (const [index, html] of hostile.entries()) {
        await part(`the sanitizer, message ${index + 1}`, async () => {
          const response = await page.request.get(url(hostileUuids[index]));
          const document = await response.text();
          expect(document, html).toContain(HTML_PAGE);
          expect(document, html).not.toContain("could not be shown in full");
          const body = document.slice(document.indexOf("<body>") + 6);
          const found = await page.evaluate(
            async ([markup, check]) => {
              const inner = Object.assign(window.document.createElement("iframe"), {
                srcdoc: `<!doctype html><body>${markup}`,
              });
              await new Promise((resolve) => {
                inner.addEventListener("load", resolve, { once: true });
                window.document.body.append(inner);
              });
              await new Promise((resolve) => {
                setTimeout(resolve, 20);
              });
              const { __hostile: ran, document: shown } = inner.contentWindow;
              const bad = new Function(`return ${check}`)()(shown.body);
              inner.remove();
              return { ran, bad };
            },
            [body, audit.toString()],
          );
          // Styles stay in the document: the policy keeps them from loading anything.
          const bad = found.bad.filter((item) => item !== "style");
          expect({ ...found, bad }, html).toEqual({ ran: undefined, bad: [] });
        });
      }
      const headers = (await page.request.get(url(hostileUuids[0]))).headers();
      await context.route(`${origin}/raw/*`, (route) =>
        route.fulfill({
          contentType: "text/html",
          headers: { "content-security-policy": headers["content-security-policy"] },
          body: hostile[Number(new URL(route.request().url()).pathname.split("/")[2])],
        }),
      );
      for (const [index, html] of hostile.entries()) {
        await part(`the policy, message ${index + 1}`, async () => {
          // A meta refresh is a navigation no policy stops: only its removal does, proven above.
          if (/http-equiv="?refresh/.test(html)) {
            return;
          }
          await page.goto(`${origin}/raw/${index}`);
          expect(await page.evaluate(() => window.__hostile), html).toBeUndefined();
        });
      }
      await context.close();
    });

    test("random markup leaves nothing but the elements and attributes that are allowed", async () => {
      const { stdout } = await promisify(execFile)(
        "bun",
        ["test/inbox/sanitized.ts", "3000", "192"],
        { cwd: root, maxBuffer: 2 ** 28 },
      );
      const { context, page } = await app("");
      const found = await page.evaluate(
        ([documents, check]) => {
          const read = new Function(`return ${check}`)();
          return documents.flatMap(({ html, shown, kept }) => {
            const [whole, part] = [shown, kept].map((markup) =>
              new DOMParser().parseFromString(
                `<!doctype html><head></head><body>${markup}`,
                "text/html",
              ),
            );
            const bad = [
              ...read(whole).filter((item) => item !== "style"),
              ...read(part),
              // Nothing may move out of the body, where the page's own markup is.
              ...whole.head.childNodes,
              ...part.head.childNodes,
            ];
            return bad.length ? [{ html, shown, kept, bad: bad.map(String) }] : [];
          });
        },
        [JSON.parse(stdout), audit.toString()],
      );
      expect(found).toEqual([]);
      await context.close();
    });

    test("asks for nothing until the reader wants the images", async () => {
      const [uuid] = await store({ html: requests });
      const { context, page, outside } = await app(frame(uuid));
      await settled(page);
      expect(outside).toEqual([]);
      expect(await (await page.request.get(url(uuid))).text()).toContain(HTML_PAGE);
      await page.goto("about:blank");
      const shown = await app(frame(uuid, "?images=1"));
      await expect.poll(() => shown.outside).toContain("https://attacker.example/i.png");
      await settled(shown.page);
      expect(shown.outside.filter((item) => !item.endsWith(".png"))).toEqual([]);
      await context.close();
      await shown.context.close();
    });

    test("reports its height as it changes, and folds the quoted text", async () => {
      const [uuid] = await store({
        html: `<p>Fine.</p><div class="gmail_quote">On Monday Ana wrote:<blockquote>${"<p>Old</p>".repeat(20)}</blockquote></div>`,
      });
      const { context, page } = await app(frame(uuid));
      const loaded = page.frames()[1];
      await expect(loaded.getByText("Fine.")).toBeVisible();
      await expect(loaded.getByText("Old").first()).toBeHidden();
      await expect.poll(() => height(page)).toBeGreaterThan(20);
      const before = await height(page);
      await loaded.locator("summary").click();
      await expect(loaded.getByText("Old").first()).toBeVisible();
      await expect.poll(() => height(page)).toBeGreaterThan(before + 300);
      await loaded.locator("summary").click();
      await expect.poll(() => height(page)).toBe(before);
      await context.close();
    });

    test("reports its height once its text is there, before its images are", async () => {
      const src = "https://images.example.com/slow.png";
      const [uuid] = await store({ html: `<p>Hello</p><img src="${src}" width="10">` });
      const { context, page } = await app("");
      // A frame that isn't drawn, as in a tab in the background, gets no call about its size.
      await page.addInitScript(() => {
        if (self !== top) {
          window.ResizeObserver = class {
            observe() {
              this.isSilent = true;
            }
          };
        }
      });
      await page.reload();
      let asked = 0;
      await page.route(src, () => {
        asked += 1;
      });
      await page.evaluate(
        (html) => {
          document.body.innerHTML = html;
        },
        frame(uuid, "?images=1"),
      );
      await expect.poll(() => asked).toBe(1);
      await expect.poll(() => height(page)).toBeGreaterThan(20);
      await context.close();
    });

    test("fits a phone, whatever width the newsletter was made for", async () => {
      const [uuid] = await store({ html: newsletter });
      const { context, page } = await app(frame(uuid), { viewport: { width: 375, height: 700 } });
      await expect.poll(() => height(page)).toBeGreaterThan(900);
      await settled(page);
      const loaded = page.frames()[1];
      const size = await loaded.evaluate(() => ({
        content: document.documentElement.scrollWidth,
        frame: innerWidth,
      }));
      expect(size.content).toBeLessThanOrEqual(size.frame);
      // Its own "height: 100%" must not hold the frame at the height it happens to have.
      expect(await height(page)).toBeGreaterThan(900);
      await context.close();
    });

    test("a table as wide as the page stays so on a phone", async () => {
      const cell = '<tr><td style="padding:0">Short</td></tr></table>';
      const [uuid] = await store({
        html: `<table width="100%" bgcolor="#eeeeee">${cell}<table style="border:0; width: 100%">${cell}<table width="600">${cell}`,
      });
      const { context, page } = await app(frame(uuid), { viewport: { width: 375, height: 700 } });
      await expect.poll(() => height(page)).toBeGreaterThan(0);
      await settled(page);
      const widths = await page
        .frames()[1]
        .evaluate(() =>
          [...window.document.querySelectorAll("table")].map(
            (table) => table.getBoundingClientRect().width / window.document.body.clientWidth,
          ),
        );
      expect(widths.slice(0, 2)).toEqual([1, 1]);
      expect(widths[2]).toBeLessThan(1);
      await context.close();
    });

    test("plain text keeps its lines, links open apart, inline images are shown", async () => {
      const [text] = await store({
        text: "See https://example.com/a?b=1&c=2.\n<b>not bold</b>\n\n> older\n> words",
      });
      const { context, page } = await app(frame(text));
      const loaded = page.frames()[1];
      const link = loaded.getByRole("link");
      await expect(link).toHaveAttribute("href", "https://example.com/a?b=1&c=2");
      await expect(link).toHaveAttribute("rel", "noopener noreferrer");
      await expect(link).toHaveAttribute("target", "_blank");
      await expect(loaded.getByText("<b>not bold</b>")).toBeVisible();
      await expect(loaded.getByText("older")).toBeHidden();
      const raw = [
        "From: Ana <ana@example.net>",
        "Subject: Picture",
        "MIME-Version: 1.0",
        "Content-Type: multipart/related; boundary=b",
        "",
        "--b",
        "Content-Type: text/html",
        "",
        `<img src="cid:pic@example.net"><p style="background:url(cid:pic@example.net)">x</p>`,
        "--b",
        "Content-Type: image/png",
        "Content-ID: <pic@example.net>",
        "Content-Transfer-Encoding: base64",
        "",
        pixel.toString("base64"),
        "--b--",
        "",
      ].join("\r\n");
      const picture = await app(frame((await store({ raw }))[0]));
      await expect
        .poll(() =>
          picture.page.frames()[1].evaluate(() => document.querySelector("img")?.naturalWidth ?? 0),
        )
        .toBe(1);
      expect(picture.outside).toEqual([]);
      await context.close();
      await picture.context.close();
    });
  });
}
