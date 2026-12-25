import { runAnalyticsContract } from "@/test/contract/analytics";
import { runCampaignsContract } from "@/test/contract/campaigns";
import { runTemplatesContract } from "@/test/contract/templates";
import { runTxContract } from "@/test/contract/tx";
import { runUnsubscribeContract } from "@/test/contract/unsubscribe";
import { runPublicContract } from "@/test/contract/public";
import { runEventsContract } from "@/test/contract/events";
import { runSequencesContract } from "@/test/contract/sequences";
import { runMaintenanceContract } from "@/test/contract/maintenance";
import { runMediaContract } from "@/test/contract/media";
import { asBody } from "@/test/read-body";
import { runImportContract } from "@/test/contract/import";
import { runWebhooksContract } from "@/test/contract/webhooks";
import { runOpenApiContract } from "@/test/contract/openapi";
import { runTemplateAuthorization } from "@/test/templates/auth-contract";
import { runDKIMSettings } from "@/test/contract/messaging-dkim";
import { runMessagingContract } from "@/test/contract/messaging";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { startContractFixture } from "@/test/contract/fixture";
import { provisionApiUser, withProduction } from "@/test/contract/owned";
import { runSettingsLive } from "@/test/settings/live";
import { runSettingsContract } from "@/test/contract/settings";
import { runListsContract } from "@/test/contract/lists";
import { runSubscribersContract } from "@/test/contract/subscribers";
import { runSubscriberQuery } from "@/test/contract/subscriber-query";
import { runSubscriberScope } from "@/test/contract/subscriber-scope";
import { runExternalContract } from "@/test/subscribers/external";
import { runRolesContract } from "@/test/contract/roles";
import { runAuthContract } from "@/test/contract/auth";
import { runContract } from "@/test/contract/runner";
import type { ContractTarget, Credentials, Mode, Profile, TargetName } from "@/test/contract/types";
import { TEST_TIMEOUT_MS } from "@/../scripts/test";

const repository = resolve(import.meta.dir, "../..");

function argumentsForRun(args: Array<string>): Record<string, string> {
  const accepted = new Set(["--mode", "--target", "--profile", "--base-url", "--case"]);
  const values: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i];
    const value = args[i + 1];
    if (
      !name ||
      !accepted.has(name) ||
      !value ||
      value.startsWith("--") ||
      values[name] !== undefined
    ) {
      throw new Error("Invalid contract CLI arguments");
    }
    values[name] = value;
  }
  return values;
}

function environmentCredentials(env: NodeJS.ProcessEnv): Credentials | undefined {
  const contractProvided =
    env.CONTRACT_API_USER !== undefined || env.CONTRACT_API_TOKEN !== undefined;
  const user = contractProvided ? env.CONTRACT_API_USER : env.REFERENCE_API_USER;
  const token = contractProvided ? env.CONTRACT_API_TOKEN : env.REFERENCE_API_TOKEN;
  if (user === undefined && token === undefined) {
    return undefined;
  }
  if (user === undefined || token === undefined) {
    throw new Error("Both synthetic credential values are required");
  }
  return { user, token };
}

async function fixtureCredentials(): Promise<Credentials> {
  const text = await readFile(resolve(repository, "test/contract/fixtures.md"), "utf-8");
  const user = /^CONTRACT_API_USER=(.+)$/m.exec(text)?.[1];
  const token = /^CONTRACT_API_TOKEN=(.+)$/m.exec(text)?.[1];
  if (!user || !token) {
    throw new Error("Synthetic fixture credentials are missing");
  }
  return { user, token };
}

async function productionAdmin(): Promise<{ user: string; password: string }> {
  const text = await readFile(resolve(repository, "test/users/fixtures.md"), "utf-8");
  const user = /^IGLO_EMAIL_ADMIN_USER=(.+)$/m.exec(text)?.[1];
  const password = /^IGLO_EMAIL_ADMIN_PASSWORD=(.+)$/m.exec(text)?.[1];
  if (!user || !password) {
    throw new Error("Synthetic production bootstrap credentials are missing");
  }
  return { user, password };
}

async function report(target: ContractTarget, caseId?: string): Promise<boolean> {
  const result = await runContract(target, caseId === undefined ? {} : { caseId });
  for (const line of result.lines) {
    process.stdout.write(`${line}\n`);
  }
  return result.passed;
}

async function main(args: Array<string>, signal: AbortSignal): Promise<void> {
  const operation = args[0];
  if (operation === "run") {
    const values = argumentsForRun(args.slice(1));
    const credentials = environmentCredentials(process.env);
    const target: ContractTarget = {
      mode: asBody<Mode>(values["--mode"]),
      target: asBody<TargetName>(values["--target"]),
      profile: asBody<Profile>(values["--profile"]),
      baseUrl:
        values["--base-url"] ??
        (values["--mode"] === "reference" ? process.env.REFERENCE_URL : undefined) ??
        "",
      ...(credentials ? { credentials } : {}),
      signal,
    };
    if (!(await report(target, values["--case"]))) {
      process.exitCode = 1;
    }
    return;
  }
  if (
    operation === "owned" &&
    (args[1] === "production" ||
      args[1] === "auth" ||
      args[1] === "roles" ||
      args[1] === "lists" ||
      args[1] === "subscribers" ||
      args[1] === "settings" ||
      args[1] === "messaging" ||
      args[1] === "templates" ||
      args[1] === "tx" ||
      args[1] === "unsubscribe" ||
      args[1] === "public" ||
      args[1] === "events" ||
      args[1] === "sequences" ||
      args[1] === "webhooks" ||
      args[1] === "bounces" ||
      args[1] === "maintenance" ||
      args[1] === "media" ||
      args[1] === "import" ||
      args[1] === "analytics" ||
      args[1] === "openapi" ||
      args[1] === "campaigns")
  ) {
    const values = argumentsForRun(args.slice(2));
    if (Object.keys(values).some((key) => key !== "--case")) {
      throw new Error("Invalid owned production arguments");
    }
    if (
      (args[1] === "auth" ||
        args[1] === "roles" ||
        args[1] === "lists" ||
        args[1] === "subscribers" ||
        args[1] === "settings" ||
        args[1] === "messaging" ||
        args[1] === "templates" ||
        args[1] === "tx" ||
        args[1] === "unsubscribe" ||
        args[1] === "public" ||
        args[1] === "events" ||
        args[1] === "sequences" ||
        args[1] === "webhooks" ||
        args[1] === "bounces" ||
        args[1] === "maintenance" ||
        args[1] === "media" ||
        args[1] === "import" ||
        args[1] === "analytics" ||
        args[1] === "openapi" ||
        args[1] === "campaigns") &&
      Object.keys(values).length
    ) {
      throw new Error("Invalid owned auth arguments");
    }
    const admin = await productionAdmin();
    // The bounces contract signs SES messages; the process fetches their certificate from AWS, so
    // it reaches a loopback stand-in instead (test/bounces/sns-tunnel.ts). Those modules generate
    // a signing key when they load, so only the bounces run imports them.
    const tunnel =
      args[1] === "bounces"
        ? await (await import("@/test/bounces/sns-tunnel")).startSnsTunnel()
        : undefined;
    const passed = await withProduction(
      resolve(repository, "dist/iglo.email"),
      signal,
      async (baseUrl, runSignal, restart, dataDir) => {
        const credentials = await provisionApiUser(baseUrl, admin);
        if (args[1] === "analytics") {
          await runAnalyticsContract({ mode: "normal", baseUrl, credentials, restart, dataDir });
          process.stdout.write("PASS analytics production contract\n");
          return true;
        }
        if (args[1] === "openapi") {
          await runOpenApiContract({ baseUrl, credentials, admin, dataDir });
          process.stdout.write("PASS openapi production contract\n");
          return true;
        }
        if (args[1] === "campaigns") {
          await runCampaignsContract({ mode: "normal", baseUrl, credentials, restart });
          process.stdout.write("PASS campaigns production contract\n");
          return true;
        }
        if (args[1] === "sequences") {
          await runSequencesContract({ baseUrl, credentials, restart });
          process.stdout.write("PASS sequences production contract\n");
          return true;
        }
        if (args[1] === "bounces") {
          const { runBouncesContract } = await import("@/test/contract/bounces");
          await runBouncesContract({ mode: "normal", baseUrl, credentials, restart, dataDir });
          process.stdout.write("PASS bounces production contract\n");
          return true;
        }
        if (args[1] === "maintenance") {
          await runMaintenanceContract({ mode: "normal", baseUrl, credentials, dataDir });
          process.stdout.write("PASS maintenance production contract\n");
          return true;
        }
        if (args[1] === "media") {
          await runMediaContract({ mode: "normal", baseUrl, credentials, restart, dataDir });
          process.stdout.write("PASS media production contract\n");
          return true;
        }
        if (args[1] === "import") {
          await runImportContract({ mode: "normal", baseUrl, credentials, dataDir });
          process.stdout.write("PASS import production contract\n");
          return true;
        }
        if (args[1] === "webhooks") {
          await runWebhooksContract({ baseUrl, credentials, restart, dataDir });
          process.stdout.write("PASS webhooks production contract\n");
          return true;
        }
        if (args[1] === "events") {
          await runEventsContract({ baseUrl, credentials, restart, dataDir });
          process.stdout.write("PASS events production contract\n");
          return true;
        }
        if (args[1] === "unsubscribe") {
          await runUnsubscribeContract({ baseUrl, credentials, restart });
          process.stdout.write("PASS unsubscribe production contract\n");
          return true;
        }
        if (args[1] === "public") {
          await runPublicContract({ mode: "normal", baseUrl, credentials, restart });
          process.stdout.write("PASS public production contract\n");
          return true;
        }
        if (args[1] === "tx") {
          await runTxContract({ mode: "normal", baseUrl, credentials, restart });
          process.stdout.write("PASS tx production contract\n");
          return true;
        }
        if (args[1] === "templates") {
          await runTemplatesContract({ mode: "normal", baseUrl, credentials, restart });
          await runTemplateAuthorization(baseUrl, credentials, admin);
          return true;
        }
        if (args[1] === "messaging") {
          await runMessagingContract({ mode: "normal", baseUrl, credentials, restart });
          await runDKIMSettings({ baseUrl, credentials, restart, dataDir });
          return true;
        }
        if (args[1] === "settings") {
          await runSettingsContract({ mode: "normal", baseUrl, credentials, restart });
          await runSettingsLive({ baseUrl, credentials, admin, restart });
          return true;
        }
        if (args[1] === "subscribers") {
          await runSubscribersContract({ mode: "normal", baseUrl, credentials });
          await runExternalContract({ baseUrl, credentials, restart });
          await runSubscriberScope({ mode: "normal", baseUrl, credentials, restart });
          await runSubscriberQuery({ mode: "normal", baseUrl, credentials });
          return true;
        }
        if (args[1] === "lists") {
          await runListsContract({ mode: "normal", baseUrl, credentials });
          return true;
        }
        if (args[1] === "roles") {
          await runRolesContract({ mode: "normal", baseUrl, credentials, admin });
          return true;
        }
        if (args[1] === "auth") {
          try {
            await runAuthContract({ mode: "normal", baseUrl, credentials, admin });
          } catch (error) {
            throw new Error(
              error instanceof Error && /^FAIL [a-zA-Z0-9-]+( \([ -~]*\))?$/.test(error.message)
                ? error.message
                : "Auth contract failed",
              { cause: error },
            );
          }
          return true;
        }
        return report(
          {
            mode: "normal",
            target: "production",
            profile: "core",
            baseUrl,
            credentials,
            signal: runSignal,
          },
          values["--case"],
        );
      },
      admin,
      // The bounces contract sends about 7,000 requests to measure the provider webhook budget.
      args[1] === "bounces" ? 120_000 : undefined,
      tunnel?.environment,
    ).then(
      async (result) => {
        await tunnel?.close();
        return result;
      },
      async (error: unknown) => {
        await tunnel?.close();
        throw error;
      },
    );
    if (!passed) {
      process.exitCode = 1;
    }
    return;
  }
  if (operation === "owned" && args[1] === "fixture" && args.length === 2) {
    const credentials = await fixtureCredentials();
    const fixture = startContractFixture(credentials);
    try {
      const base = {
        mode: "normal",
        target: "fixture",
        baseUrl: fixture.origin,
        credentials,
        signal,
      } as const;
      const staged = await report({ ...base, profile: "staged" });
      const probe = await report({ ...base, profile: "probe" });
      if (!staged || !probe) {
        process.exitCode = 1;
      }
    } finally {
      await fixture.close();
    }
    return;
  }
  throw new Error("Use run with explicit mode/target/profile or owned production/fixture");
}

async function execute(): Promise<void> {
  const controller = new AbortController();
  let interrupted = false;
  const abort = () => {
    interrupted = true;
    controller.abort();
  };
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);
  try {
    await main(
      process.argv.slice(2),
      AbortSignal.any([controller.signal, AbortSignal.timeout(TEST_TIMEOUT_MS)]),
    );
  } catch (error: unknown) {
    // Validation errors never echo arguments, URLs, environment, or credentials.
    process.stderr.write(
      `${interrupted ? "Contract run interrupted" : error instanceof Error ? error.message : "Contract run failed"}\n`,
    );
    process.exitCode = interrupted ? 130 : 1;
  } finally {
    process.off("SIGINT", abort);
    process.off("SIGTERM", abort);
  }
}

await execute();
