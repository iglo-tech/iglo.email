import { test, expect } from "bun:test";
import { createInstanceSender } from "@/inbox/instance-sender";
import type { Draft } from "@/inbox/types";
import { createDispatcher } from "@/messaging/dispatcher";
import { createInstanceSettings } from "@/settings/instance";
import { createAddressValidation } from "@/validation/validator";
import { drafts, primary, owner } from "@/test/inbox/draft-fixture";
import { sinkServer } from "@/test/messaging/sender";
import { readJson } from "@/test/read-body";
import { TestClock } from "@/test/server/fixture";
import { startSink } from "@/test/tx/sink";
import { untilState } from "@/test/wait";

test("the instance allowlist, suppression, quota and shared transactional rate all apply without projects", async () => {
  const f = await drafts();
  const clock = new TestClock();
  const settings = createInstanceSettings(f.db, clock);
  const sink = await startSink({ clock });
  const dispatcher = createDispatcher({
    clock,
    smtp: () => [sinkServer(sink.port)],
    rate: () => 1,
  });
  let bounced = false,
    held = false,
    configured = false;
  const validation = createAddressValidation({
    db: f.db,
    clock,
    settings: settings.reader,
    attention() {},
    history: () => ({ hardBounced: bounced, complained: false }),
  });
  try {
    const snapshot = {
      maxSendRate: 1,
      max24HourSend: 1000,
      sentLast24Hours: 20,
      productionAccessEnabled: true,
      sendingEnabled: true,
      readAt: clock.now().toISOString(),
    };
    f.state.instanceSender = createInstanceSender({
      db: f.db,
      settings: settings.reader,
      dispatcher,
      validation,
      rootUrl: "https://admin.example.test",
      ses: {
        current: () => ({ configured, snapshot: configured ? snapshot : null, error: null }),
        held: () => held,
      },
    });
    const save = (senders: Array<string>, enabled = true) =>
      settings.update((current) => ({
        ...current,
        "inbox.enabled": true,
        "validation.enabled": enabled,
        "inbox.owner_senders": senders,
      }));
    const make = async () =>
      (
        await readJson<{ data: Draft }>(
          await f.call(owner, "POST", "/drafts", { ...f.input, from: primary }),
        )
      ).data;
    const draft = await make();
    const send = (d: Draft) =>
      f.call(
        owner,
        "POST",
        "/drafts/:uuid/send",
        { revision: d.revision, attachments: [] },
        d.uuid,
      );
    const refusal = () => send(draft).catch((error: unknown) => error);
    expect(settings.read()["inbox.owner_senders"]).toEqual([]);
    for (const invalid of [
      "*@unmapped.test",
      "owner@bücher.test/foo",
      "owner@unmapped.test/path",
      "owner@[127.0.0.1]",
      "Name <owner@unmapped.test>",
      "@unmapped.test",
      "owner@unmapped.test\r\n",
    ]) {
      expect(() => save([invalid])).toThrow();
    }
    save(["team@bücher.test"]);
    expect(settings.read()["inbox.owner_senders"]).toEqual(["team@xn--bcher-kva.test"]);
    save(["else@unmapped.test"]);
    expect(await refusal()).toMatchObject({ status: 403 });
    save([primary], false);
    expect(await refusal()).toMatchObject({ status: 403 });
    save([primary.toUpperCase(), primary]);
    expect(settings.read()["inbox.owner_senders"]).toEqual([primary]);
    expect(await refusal()).toMatchObject({ status: 503 });
    configured = true;
    held = true;
    expect(await refusal()).toMatchObject({ status: 503 });
    held = false;
    bounced = true;
    expect(await refusal()).toMatchObject({ status: 400 });
    bounced = false;
    f.state.render = () => save([]);
    expect(await refusal()).toMatchObject({ status: 403 });
    expect(sink.messages).toHaveLength(0);
    f.state.render = () => {};
    save([primary]);
    const first = send(draft);
    await untilState(() => clock.sleeping > 0, { label: "first transactional start" });
    clock.advance(1000);
    await first;
    expect(sink.messages).toHaveLength(1);
    expect(sink.messages[0]?.from).toContain(primary);
    const second = await make();
    const pending = send(second);
    await untilState(() => f.store.message(second.uuid)?.status === "sending", {
      label: "second message claimed",
    });
    expect(sink.messages).toHaveLength(1);
    clock.advance(1000);
    await pending;
    expect(sink.messages).toHaveLength(2);
    const third = await make();
    const revoked = send(third);
    await untilState(() => f.store.message(third.uuid)?.status === "sending", {
      label: "waiting for a transactional start",
    });
    save([]);
    clock.advance(1000);
    await revoked;
    expect(sink.messages).toHaveLength(2);
    expect(f.store.message(third.uuid)?.status).toBe("failed");
  } finally {
    await dispatcher.close();
    await validation.stop();
    settings.close();
    await sink.close();
    f.close();
  }
});
