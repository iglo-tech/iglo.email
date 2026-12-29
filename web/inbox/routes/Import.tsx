import {
  Banner,
  Button,
  Checkbox,
  Input,
  Meter,
  Select,
  useKumoToastManager,
} from "@cloudflare/kumo";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { ImapImportInput, ImportJob } from "@/inbox/types";
import { active } from "@/web/inbox/lib/access";
import { SelectedMail } from "@/web/inbox/components/SelectedMail";
import { LoadError, Loading } from "@/web/inbox/components/Loading";
import { api, errorText, hasStatus, isOffline } from "@/web/inbox/lib/api";
import { messageDate, plural } from "@/web/inbox/lib/format";
import {
  failureLines,
  folderError,
  jobError,
  leftOut,
  lostSight,
  serverOf,
  spokenState,
} from "@/web/inbox/lib/import-texts";
import { keys, useProjects } from "@/web/inbox/lib/queries";
import type { ProjectMailboxes } from "@/web/inbox/lib/queries";

const providers = {
  gmail: { label: "Gmail or Google Workspace", host: "imap.gmail.com" },
  icloud: { label: "iCloud Mail", host: "imap.mail.me.com" },
  fastmail: { label: "Fastmail", host: "imap.fastmail.com" },
  other: { label: "Another provider", host: "" },
} as const;
type Provider = keyof typeof providers;

const isProvider = (value: string | null): value is Provider =>
  value !== null && value in providers;

function PasswordHelp({ provider }: { readonly provider: Provider }) {
  if (provider === "gmail") {
    return (
      <>
        Your normal password won't work.{" "}
        <a
          href="https://myaccount.google.com/apppasswords"
          target="_blank"
          rel="noreferrer"
          className="text-kumo-link underline max-md:-my-3.5 max-md:inline-block max-md:py-3.5"
        >
          Create an app password
        </a>{" "}
        at Google and paste it here.
      </>
    );
  }
  return provider === "other"
    ? "Many providers want a separate app password here."
    : "Create an app password in your account settings and paste it here.";
}

/** A start whose answer was lost, with the imports known before it. */
interface LostStart extends Pick<ImportJob, "mailbox_uuid" | "username"> {
  readonly known: ReadonlySet<string>;
}

function ImportForm({
  projects,
  hasArrived,
  onStarted,
  onLost,
}: {
  readonly projects: ReadonlyArray<ProjectMailboxes>;
  /** The import of the last start is listed although its answer was lost. */
  readonly hasArrived: boolean;
  readonly onStarted: (uuid: string) => void;
  readonly onLost: (start: LostStart | null) => void;
}) {
  const client = useQueryClient();
  const mailboxes = projects.flatMap((project) =>
    project.mailboxes.map((mailbox) => ({ value: `${project.slug}/${mailbox.uuid}`, mailbox })),
  );
  const [target, setTarget] = useState(mailboxes[0]?.value ?? "");
  const [provider, setProvider] = useState<Provider>("gmail");
  const [host, setHost] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [port, setPort] = useState("993");
  const [hasDrafts, setDrafts] = useState(false);
  const [isBusy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [slug = "", mailbox = ""] = target.split("/");

  const start = async (event: FormEvent) => {
    event.preventDefault();
    const isOther = provider === "other";
    const typed = serverOf(host, port);
    const server = isOther ? typed.host : providers[provider].host;
    if (!server || !username.trim() || !password) {
      setProblem("Fill in the server, the user name and the password.");
      return;
    }
    if (!/^[a-zA-Z0-9.:-]+$/.test(server)) {
      setProblem("The server is only a name, like imap.example.com, without https:// or a path.");
      return;
    }
    const number = Number(typed.port);
    if (isOther && !(/^\d+$/.test(typed.port) && number >= 1 && number <= 65_535)) {
      setProblem("The port is a number from 1 to 65535. Most servers use 993.");
      return;
    }
    const include: ImapImportInput["include"] = hasDrafts ? ["drafts"] : [];
    setBusy(true);
    setProblem("");
    onLost(null);
    const listed = client.getQueryData<ReadonlyArray<ImportJob>>(keys.imports(slug));
    // The request has it. Whatever the answer is, it doesn't stay in the page.
    setPassword("");
    try {
      const job = await api.startImport(slug, {
        mailbox,
        host: server,
        port: isOther ? number : undefined,
        username: username.trim(),
        password,
        include,
      });
      onStarted(job.uuid);
      // Shown even if the list doesn't load now, so nobody starts it a second time.
      client.setQueryData<ReadonlyArray<ImportJob>>(keys.imports(slug), (jobs = []) => [
        job,
        ...jobs.filter(({ uuid }) => uuid !== job.uuid),
      ]);
    } catch (error) {
      if (isOffline(error) && listed) {
        onLost({
          mailbox_uuid: mailbox,
          username: username.trim(),
          known: new Set(listed.map(({ uuid }) => uuid)),
        });
      }
      setProblem(
        hasStatus(error, 409)
          ? "An import is running. Wait until it ends, or cancel it below."
          : errorText(error),
      );
    }
    // Also after an error: the answer can be lost although the import has started.
    await client.invalidateQueries({ queryKey: keys.imports(slug) });
    setBusy(false);
  };

  if (mailboxes.length === 0) {
    return (
      <p className="rounded-lg border border-dashed border-kumo-line px-4 py-8 text-center text-sm text-kumo-subtle">
        Add a mailbox first. Your old mail goes into it.
      </p>
    );
  }
  return (
    <form className="space-y-5" noValidate onSubmit={(event) => void start(event)}>
      <div className="grid items-start gap-5 md:grid-cols-2">
        <Select
          label="Import from"
          className="w-full max-md:h-11"
          value={provider}
          onValueChange={(value: string | null) => isProvider(value) && setProvider(value)}
          items={Object.fromEntries(
            Object.entries(providers).map(([id, item]) => [id, item.label]),
          )}
        />
        <Select
          label="Into mailbox"
          className="w-full max-md:h-11"
          value={target}
          onValueChange={(value: string | null) => value && setTarget(value)}
          items={Object.fromEntries(mailboxes.map((item) => [item.value, item.mailbox.address]))}
        />
        {provider === "other" && (
          <div className="grid gap-5 md:col-span-2 md:grid-cols-[1fr_8rem]">
            <Input
              label="IMAP server"
              placeholder="imap.example.com"
              autoCapitalize="off"
              spellCheck={false}
              className="w-full max-md:h-11"
              value={host}
              onChange={(event) => setHost(event.target.value)}
            />
            <Input
              label="Port"
              inputMode="numeric"
              autoComplete="off"
              className="w-full max-md:h-11"
              value={port}
              onChange={(event) => setPort(event.target.value.trim())}
            />
          </div>
        )}
        <Input
          label="Email address there"
          type="email"
          autoComplete="off"
          className="w-full max-md:h-11"
          value={username}
          onChange={(event) => setUsername(event.target.value)}
        />
        <Input
          label="App password"
          type="password"
          autoComplete="off"
          description={<PasswordHelp provider={provider} />}
          className="w-full max-md:h-11"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
        />
      </div>
      <fieldset className="flex flex-col items-start gap-3 max-md:gap-0">
        <legend className="mb-3 max-md:mb-1 text-sm font-medium">Also import</legend>
        <Checkbox label="Drafts" checked={hasDrafts} onCheckedChange={(on) => setDrafts(on)} />
      </fieldset>
      {problem && !hasArrived && (
        <div role="alert">
          <Banner variant="error" description={problem} />
        </div>
      )}
      <Button type="submit" variant="primary" className="max-md:h-11" loading={isBusy}>
        Start import
      </Button>
    </form>
  );
}

const outcomes: Record<ImportJob["status"], string> = {
  running: "Running",
  completed: "Finished",
  failed: "Stopped",
  cancelled: "Cancelled",
};

function JobCard({
  slug,
  job,
  address,
  lost,
  isFollowed,
}: {
  readonly slug: string;
  readonly job: ImportJob;
  readonly address: string;
  /** Why the state of a running job isn't known, if it isn't. */
  readonly lost: string;
  readonly isFollowed: boolean;
}) {
  const client = useQueryClient();
  const toasts = useKumoToastManager();
  const folders = job.folders.filter((folder) => folder.skip_reason === undefined);
  // One that failed stays incomplete while the import goes on with the next.
  const current = folders.find(
    (folder) => !folder.error && folder.processed < (folder.total ?? Infinity),
  );
  // By folder, since the server counts each one only when it gets there.
  const total = current?.total ?? null;
  const processed =
    current?.processed ?? folders.reduce((sum, folder) => sum + folder.processed, 0);
  // The server lists the folders once it is signed in to the old account.
  const isSignedIn = job.folders.length > 0;
  const failures = failureLines(job);
  const card = useRef<HTMLLIElement>(null);
  const shownAt = useRef<number | null>(null);
  // Only until the sign-in is settled, and not once the reader has scrolled away from it.
  const stage = isSignedIn ? "signed in" : job.status;
  useEffect(() => {
    const top = card.current?.getBoundingClientRect().top;
    if (isFollowed && (shownAt.current === null || shownAt.current === top)) {
      card.current?.scrollIntoView({ block: "nearest" });
      shownAt.current = card.current?.getBoundingClientRect().top ?? null;
    }
  }, [isFollowed, stage]);
  const unnamed = job.failed - job.failures.length;
  const cancel = async () => {
    try {
      await api.cancelImport(slug, job.uuid);
    } catch (error) {
      toasts.add({ title: "That didn't work", description: errorText(error), variant: "error" });
    }
    await client.invalidateQueries({ queryKey: keys.imports(slug) });
  };
  return (
    <li ref={card} className="scroll-my-4 px-4 py-3 text-sm">
      <div className="flex items-center justify-between gap-3">
        <p className="min-w-0 truncate font-medium">
          {job.username} <span className="font-normal text-kumo-subtle">into {address}</span>
        </p>
        <span className="shrink-0 text-kumo-subtle">{lost ? "Unknown" : outcomes[job.status]}</span>
      </div>
      {lost ? (
        <p className="mt-1 text-kumo-danger">{lost}</p>
      ) : job.status === "running" ? (
        <>
          <div className="mt-2 flex items-end gap-3">
            <div className="min-w-0 flex-1">
              <Meter
                label={!isSignedIn ? "Signing in" : (current?.name ?? "Finishing")}
                value={total === null ? 0 : processed}
                max={Math.max(1, total ?? 0)}
                customValue={
                  total === null
                    ? `${processed.toLocaleString()} so far`
                    : `${processed.toLocaleString()} of ${total.toLocaleString()}`
                }
              />
            </div>
            <Button size="sm" className="max-md:h-11" onClick={() => void cancel()}>
              Cancel
            </Button>
          </div>
          {isSignedIn && <p className="mt-1 text-kumo-subtle">You can close this page.</p>}
        </>
      ) : (
        <p className="mt-1 text-kumo-subtle">
          {plural(job.imported, "message")} imported
          {job.duplicates > 0 && `, ${job.duplicates.toLocaleString()} already processed`}
          {job.finished_at && ` · ${messageDate(job.finished_at)}`}
        </p>
      )}
      {job.notice && <p className="mt-1 break-words text-kumo-subtle">{job.notice}</p>}
      {job.status === "failed" && <p className="mt-1 text-kumo-danger">{jobError(job)}</p>}
      {folders.map(
        (folder) =>
          folder.error && (
            <p key={folder.name} className="mt-1 break-words text-kumo-danger">
              {folder.name}: {folderError(folder.error)}
            </p>
          ),
      )}
      {leftOut(job).map((group) => (
        <p key={group.hint} className="mt-1 break-words text-kumo-subtle">
          Not imported:{" "}
          {group.folders
            .map(({ name, total: count }) =>
              count === null ? name : `${name} (${plural(count, "message")})`,
            )
            .join(", ")}
          . {group.hint}
        </p>
      ))}
      {job.skipped > 0 && (
        <p className="mt-1 text-kumo-subtle">
          {plural(job.skipped, "message")} left out: spam, deleted mail, or drafts you didn't
          choose.
        </p>
      )}
      {job.failed > 0 && (
        <div className="mt-1 text-kumo-subtle">
          <p>
            {plural(job.failed, "message")} couldn't be imported.{" "}
            {job.failed === 1 ? "It's" : "They're"} still in your old account.
          </p>
          <ul className="ml-5 list-disc break-words">
            {failures.map(({ text, count }) => (
              <li key={text}>
                {text}
                {count > 1 && ` (${plural(count, "message")})`}
              </li>
            ))}
            {failures.length > 0 && unnamed > 0 && <li>{unnamed.toLocaleString()} more</li>}
          </ul>
        </div>
      )}
    </li>
  );
}

export function ImportSettings() {
  const { projects, isPending, isError, refetch } = useProjects();
  const jobs = useQueries({
    queries: projects.map((project) => ({
      queryKey: keys.imports(project.slug),
      queryFn: () => api.importJobs(project.slug),
      refetchInterval: (query: { state: { data?: ReadonlyArray<ImportJob> | undefined } }) =>
        query.state.data?.some((job) => job.status === "running") ? 2000 : false,
    })),
  });
  const [started, setStarted] = useState("");
  const [lostStart, setLostStart] = useState<LostStart | null>(null);
  if (isPending) {
    return <Loading label="Loading" />;
  }
  if (isError && projects.length === 0) {
    return <LoadError error={null} onRetry={refetch} />;
  }
  const rows = projects
    .flatMap((project, index) =>
      (jobs[index]?.data ?? []).map((job) => ({
        job,
        slug: project.slug,
        lost: job.status === "running" && jobs[index]?.isError ? lostSight(jobs[index].error) : "",
        address:
          project.mailboxes.find((mailbox) => mailbox.uuid === job.mailbox_uuid)?.address ??
          "a deleted mailbox",
      })),
    )
    .toSorted((a, b) => b.job.created_at.localeCompare(a.job.created_at));
  const arrived =
    lostStart &&
    rows.find(
      ({ job }) =>
        job.mailbox_uuid === lostStart.mailbox_uuid &&
        job.username === lostStart.username &&
        !lostStart.known.has(job.uuid),
    );
  const followed = arrived ?? rows.find(({ job }) => job.uuid === started);
  return (
    <div>
      <p role="status" className="sr-only">
        {followed && spokenState(followed.job, followed.lost)}
      </p>
      {active() && projects[0]?.slug === "" && projects[0].mailboxes.length > 0 && (
        <>
          <SelectedMail mailboxes={projects[0].mailboxes} />
          <h2 className="mb-2 text-base font-semibold">Import from an IMAP account</h2>
        </>
      )}
      <p className="mb-6 text-sm text-kumo-subtle">
        Copy your old mail here. Nothing changes in the old account, and you can run it again later:
        only new mail is added.
      </p>
      <ImportForm
        projects={projects}
        hasArrived={!!arrived}
        onStarted={setStarted}
        onLost={setLostStart}
      />
      {rows.length > 0 && (
        <section className="mt-10">
          <h2 className="mb-2 text-base font-semibold">Imports</h2>
          <ul className="divide-y divide-kumo-line rounded-lg border border-kumo-line">
            {rows.map(({ job, slug, address, lost }) => (
              <JobCard
                key={job.uuid}
                slug={slug}
                job={job}
                address={address}
                lost={lost}
                isFollowed={job.uuid === followed?.job.uuid}
              />
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
