// B192c: 1:1 mail shares the mail server's connections with campaigns and transactional mail. When
// one message runs into the 60 s limit, the pool cancels what waits for a connection behind it. None
// of that has left, so none may be reported as sent, and none may go out later.
import { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { must } from "@/invariant";
import { projectDirectory } from "@/projects/layout";
import { TEAM } from "@/test/inbox/mail";
import { read, wired } from "@/test/inbox/wired";
import { waitWall } from "@/test/wait";

setDefaultTimeout(60_000);
test("mail cancelled behind a stalled 1:1 message is reported as not sent and never goes out", async () => {
  const f = await wired({ alone: true });
  try {
    const call = async <T = { id: number }>(method: string, path: string, body?: unknown) => {
      const answer = await f.project<T>("main", method, path, body);
      expect([path, answer.status, answer.message]).toEqual([path, 200, ""]);
      return answer.data;
    };
    const { data: settings } = await read<{ smtp: Array<Record<string, unknown>> }>(
      await f.call("GET", "/api/instance/settings"),
    );
    await f.settings({ smtp: [{ ...settings.smtp[0], password: "", max_conns: 1 }] });
    const team = await f.mailbox("main", TEAM);
    const list = await call("POST", "/api/lists", {
      name: "News",
      type: "private",
      optin: "single",
    });
    for (const [name, lists] of [
      ["reader", [list.id]],
      ["buyer", []],
    ] as const) {
      await call("POST", "/api/subscribers", {
        email: `${name}@example.net`,
        name,
        status: "enabled",
        lists,
        preconfirm_subscriptions: true,
      });
    }
    const templates = await call<Array<{ id: number; type: string }>>("GET", "/api/templates");
    const template = must(
      templates.find((item) => item.type === "tx"),
      "template",
    );
    const campaign = await call("POST", "/api/campaigns", {
      name: "News",
      subject: "News",
      lists: [list.id],
      content_type: "html",
      body: "<p>Hi</p>",
    });

    const db = new Database(join(projectDirectory(f.dataDir, "main"), "iglo-email.db"), {
      readonly: true,
    });
    f.endpoint.hold = () => true;
    const { data: draft } = await f.draft("main", team);
    const stalled = f.send("main", draft.uuid);
    await waitWall(() => f.sink.heldOpen() === 1);
    f.clock.advance(1000);
    await call("POST", "/api/tx", {
      subscriber_email: "buyer@example.net",
      template_id: template.id,
      async: true,
    });
    await call("PUT", `/api/campaigns/${campaign.id}/status`, { status: "running" });
    const states = async () => {
      const { results } = await call<{
        results: Array<{ to_email: string; status: string; error: string }>;
      }>("GET", "/api/sends?per_page=100");
      const tx = results.find((row) => row.to_email === "buyer@example.net");
      const delivery = db
        .query<{ status: string }, []>("SELECT status FROM campaign_deliveries")
        .get();
      return { tx: tx?.status, error: tx?.error, campaign: delivery?.status };
    };
    const begun = f.clock.now().getTime();
    await waitWall(async () => {
      const { tx, campaign: delivery } = await states();
      const claimed = tx === "sending" && delivery === "claimed";
      if (!claimed) {
        f.clock.advance(100);
        await Bun.sleep(10);
      }
      return claimed;
    });
    // Both are in the pool's queue by now, well before their own limits.
    await Bun.sleep(200);
    expect(f.sink.messages).toEqual([]);

    f.endpoint.hold = () => false;
    f.clock.advance(59_000 - (f.clock.now().getTime() - begun));
    expect((await stalled).data.status).toBe("unknown");
    await waitWall(async () => (await states()).campaign !== "claimed");
    expect(await states()).toEqual({ tx: "failed", error: "not_accepted", campaign: "failed" });

    // A new connection takes the next message; the cancelled ones are gone for good.
    for (let hour = 0; hour < 24; hour++) {
      f.clock.advance(3_600_000);
      await Bun.sleep(20);
    }
    const next = await f.draft("main", team);
    expect((await f.send("main", next.data.uuid)).data.status).toBe("sent");
    expect(f.sink.messages.map((message) => message.to)).toEqual([["ana@example.net"]]);
    expect(await states()).toEqual({ tx: "failed", error: "not_accepted", campaign: "failed" });
    db.close();
  } finally {
    await f.close();
  }
});
