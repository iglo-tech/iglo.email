import { Banner, Button, Input, Select, Switch, useKumoToastManager } from "@cloudflare/kumo";
import { ArrowLeftIcon, PencilSimpleIcon, PlusIcon, TrashIcon } from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { useNavigate, useSearchParams } from "react-router";
import type { Alias, Mailbox, MailboxInput } from "@/inbox/types";
import { ConfirmDialog } from "@/web/inbox/components/ConfirmDialog";
import { IconButton } from "@/web/inbox/components/IconButton";
import { LoadError, Loading } from "@/web/inbox/components/Loading";
import { RichTextField } from "@/web/inbox/components/RichText";
import { isAddress } from "@/web/inbox/lib/addresses";
import { api, ApiError, errorText } from "@/web/inbox/lib/api";
import { domainOf, plural } from "@/web/inbox/lib/format";
import { cleanHtml, textOf } from "@/web/inbox/lib/html";
import { settingsPath } from "@/web/inbox/lib/navigation";
import { keys, useProjects } from "@/web/inbox/lib/queries";
import type { ProjectMailboxes } from "@/web/inbox/lib/queries";
import { useUI } from "@/web/inbox/state/ui";
import type { MailboxEdit } from "@/web/inbox/state/ui";

function MailboxCard({
  project,
  mailbox,
  onEdit,
}: {
  readonly project: ProjectMailboxes;
  readonly mailbox: Mailbox;
  readonly onEdit: () => void;
}) {
  const others = mailbox.aliases.map((alias) => alias.address);
  return (
    <li className="flex items-center gap-3 px-4 py-3">
      <div className="min-w-0 flex-1 text-sm">
        <p className="flex items-center gap-2 font-medium text-kumo-default">
          <span className="truncate">{mailbox.address}</span>
          {mailbox.is_default && project.mailboxes.length > 1 && (
            <span className="shrink-0 rounded bg-kumo-fill px-1.5 py-0.5 text-xs font-normal text-kumo-subtle">
              Default
            </span>
          )}
        </p>
        <p className="truncate text-kumo-subtle">
          {mailbox.display_name || "No sender name"}
          {others.length > 0 && ` · also ${others.join(", ")}`}
        </p>
        {mailbox.catch_all_domain && (
          <p className="truncate text-kumo-subtle">
            Takes all other mail to {mailbox.catch_all_domain}
          </p>
        )}
      </div>
      <IconButton label={`Edit ${mailbox.address}`} icon={PencilSimpleIcon} onClick={onEdit} />
    </li>
  );
}

function DeleteMailbox({
  slug,
  mailbox,
  onDone,
}: {
  readonly slug: string;
  readonly mailbox: Mailbox;
  readonly onDone: () => Promise<void>;
}) {
  const toasts = useKumoToastManager();
  const [isAsking, setAsking] = useState(false);
  const count = mailbox.thread_count;
  const remove = async () => {
    try {
      await api.deleteMailbox(slug, mailbox.uuid, count > 0);
      toasts.add({ title: "Mailbox deleted" });
      await onDone();
    } catch (error) {
      toasts.add({
        title: "The mailbox wasn't deleted",
        description: errorText(error),
        variant: "error",
      });
    }
  };
  return (
    <section className="mt-10 border-t border-kumo-line pt-6">
      <h3 className="text-sm font-semibold">Delete this mailbox</h3>
      <p className="mt-1 mb-3 text-sm text-kumo-subtle">
        New mail to this address will wait under "Mail without a mailbox".
      </p>
      <Button
        variant="secondary-destructive"
        className="max-md:h-11"
        onClick={() => setAsking(true)}
      >
        Delete mailbox
      </Button>
      <ConfirmDialog
        isOpen={isAsking}
        title={`Delete ${mailbox.address}?`}
        confirm={count > 0 ? "Delete mailbox and mail" : "Delete mailbox"}
        isDestructive
        onClose={() => setAsking(false)}
        onConfirm={remove}
      >
        {count > 0
          ? `Its ${plural(count, "conversation")} will be deleted too. You can't get them back.`
          : "It has no mail."}
      </ConfirmDialog>
    </section>
  );
}

function AliasFields({
  aliases,
  onChange,
}: {
  readonly aliases: ReadonlyArray<Alias>;
  readonly onChange: (aliases: ReadonlyArray<Alias>) => void;
}) {
  const change = (index: number, next: Partial<Alias>) =>
    onChange(aliases.map((alias, at) => (at === index ? { ...alias, ...next } : alias)));
  return (
    <fieldset>
      <legend className="text-sm font-medium">Other addresses</legend>
      <p className="mt-1 mb-3 text-sm text-kumo-subtle">
        Mail to these arrives here too, and you can send from them.
      </p>
      <ul className="space-y-3">
        {aliases.map((alias, index) => (
          // The rows have no other identity until they are saved.
          <li key={index} className="flex items-start gap-2 max-md:flex-wrap">
            <Input
              aria-label={`Address ${index + 1}`}
              type="email"
              placeholder="sales@example.com"
              className="w-full max-md:h-11"
              value={alias.address}
              onChange={(event) => change(index, { address: event.target.value })}
            />
            <Input
              aria-label={`Sender name ${index + 1}`}
              placeholder="Sender name"
              className="w-full max-md:h-11"
              value={alias.display_name}
              onChange={(event) => change(index, { display_name: event.target.value })}
            />
            <IconButton
              label={`Remove ${alias.address || "address"}`}
              icon={TrashIcon}
              onClick={() => onChange(aliases.toSpliced(index, 1))}
            />
          </li>
        ))}
      </ul>
      <Button
        size="sm"
        className="mt-3 max-md:h-11"
        icon={<PlusIcon size={14} aria-hidden />}
        onClick={() => onChange([...aliases, { address: "", display_name: "" }])}
      >
        Add an address
      </Button>
    </fieldset>
  );
}

function MailboxForm({
  projects,
  project,
  mailbox,
  suggested,
  onClose,
}: {
  readonly projects: ReadonlyArray<ProjectMailboxes>;
  readonly project: ProjectMailboxes;
  /** Absent for a new one. */
  readonly mailbox: Mailbox | undefined;
  readonly suggested: string;
  readonly onClose: () => void;
}) {
  const client = useQueryClient();
  const toasts = useKumoToastManager();
  const [initial] = useState<MailboxEdit>(() => ({
    target: `${project.slug}/${mailbox?.uuid ?? ""}`,
    slug: project.slug,
    address: mailbox?.address ?? suggested,
    name: mailbox?.display_name ?? "",
    aliases: mailbox?.aliases ?? [],
    isDefault: mailbox?.is_default ?? false,
    catchAll: Boolean(mailbox?.catch_all_domain),
    signature: mailbox?.signature_html ?? "",
  }));
  const pending = useUI((state) => state.mailboxEdit);
  const fields = pending?.target === initial.target ? pending : initial;
  const { slug, address, name, aliases, isDefault, catchAll, signature } = fields;
  const change = (patch: Partial<MailboxEdit>) => {
    const ui = useUI.getState();
    const current = ui.mailboxEdit?.target === initial.target ? ui.mailboxEdit : initial;
    ui.setMailboxEdit({ ...current, ...patch });
  };
  useEffect(
    () => () => {
      const ui = useUI.getState();
      if (!ui.isSignedOut && ui.mailboxEdit?.target === initial.target) {
        ui.setMailboxEdit(null);
      }
    },
    [initial],
  );
  const [isBusy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const domain = mailbox?.catch_all_domain ?? domainOf(address.trim());
  const hasDomain = isAddress(address.trim());

  const refresh = async () => {
    await Promise.all([
      client.invalidateQueries({ queryKey: keys.mailboxes(slug) }),
      client.invalidateQueries({ queryKey: keys.summary }),
    ]);
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    const wanted = aliases.filter((alias) => alias.address.trim());
    const wrong = [address, ...wanted.map((alias) => alias.address)].find(
      (value) => !isAddress(value.trim()),
    );
    if (wrong !== undefined) {
      setProblem(wrong ? `"${wrong}" isn't a full email address.` : "Enter the address.");
      return;
    }
    const input: MailboxInput = {
      display_name: name.trim(),
      signature_html: textOf(signature).length > 0 ? cleanHtml(signature) : "",
      is_default: isDefault,
      catch_all_domain: catchAll ? domain : null,
      aliases: wanted.map((alias) => ({
        address: alias.address.trim(),
        display_name: alias.display_name.trim(),
      })),
    };
    setBusy(true);
    setProblem("");
    try {
      await (mailbox
        ? api.updateMailbox(slug, mailbox.uuid, input)
        : api.createMailbox(slug, { address: address.trim(), ...input }));
      await refresh();
      toasts.add({ title: mailbox ? "Saved" : "Mailbox added" });
      onClose();
    } catch (error) {
      setProblem(error instanceof ApiError ? error.message : errorText(error));
      setBusy(false);
    }
  };

  return (
    <div>
      <div className="mb-6 flex items-center gap-1 max-md:-ml-3">
        <IconButton label="Back to mailboxes" icon={ArrowLeftIcon} onClick={onClose} />
        <h2 className="min-w-0 truncate text-base font-semibold">
          {mailbox ? mailbox.address : "Add a mailbox"}
        </h2>
      </div>
      <form className="space-y-7" noValidate onSubmit={(event) => void save(event)}>
        {!mailbox && (
          <div className="grid gap-4 md:grid-cols-2">
            {projects.length > 1 && (
              <Select
                label="Project"
                className="w-full max-md:h-11"
                value={slug}
                onValueChange={(value: string | null) => value && change({ slug: value })}
                items={Object.fromEntries(projects.map((item) => [item.slug, item.name]))}
              />
            )}
            <Input
              label="Address"
              type="email"
              autoFocus
              placeholder="hello@example.com"
              className="w-full max-md:h-11"
              value={address}
              onChange={(event) => change({ address: event.target.value })}
            />
          </div>
        )}
        <Input
          label="Your name"
          description="People see it next to the address."
          autoComplete="name"
          className="w-full max-md:h-11"
          value={name}
          onChange={(event) => change({ name: event.target.value })}
        />
        <AliasFields aliases={aliases} onChange={(value) => change({ aliases: value })} />
        <div className="space-y-4">
          <Switch
            label={
              hasDomain || mailbox?.catch_all_domain
                ? `Also take mail to every other address at ${domain}`
                : "Also take mail to every other address at this domain"
            }
            checked={catchAll}
            onCheckedChange={(value) => change({ catchAll: value })}
          />
          <Switch
            label="Write new messages from this mailbox by default"
            checked={isDefault}
            disabled={mailbox?.is_default}
            onCheckedChange={(value) => change({ isDefault: value })}
          />
        </div>
        <div>
          <p className="mb-2 text-sm font-medium">Signature</p>
          <RichTextField
            html={signature}
            label="Signature"
            placeholder="Added below every message you write"
            onChange={(value) => change({ signature: value })}
          />
        </div>
        {problem && (
          <div role="alert">
            <Banner variant="error" description={problem} />
          </div>
        )}
        <div className="flex gap-2">
          <Button type="submit" variant="primary" className="max-md:h-11" loading={isBusy}>
            {mailbox ? "Save" : "Add mailbox"}
          </Button>
          <Button className="max-md:h-11" onClick={onClose}>
            Cancel
          </Button>
        </div>
      </form>
      {mailbox && (
        <DeleteMailbox
          slug={slug}
          mailbox={mailbox}
          onDone={async () => {
            await refresh();
            onClose();
          }}
        />
      )}
    </div>
  );
}

export function MailboxSettings() {
  const { projects, isPending, isError, refetch } = useProjects();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [slug, uuid] = (params.get("edit") ?? "").split("/");
  const project = projects.find((item) => item.slug === slug);
  const mailbox = project?.mailboxes.find((item) => item.uuid === uuid);
  if (isPending) {
    return <Loading label="Loading your mailboxes" />;
  }
  if (isError && projects.length === 0) {
    return <LoadError error={null} onRetry={refetch} />;
  }
  const [first] = projects;
  if (params.has("edit") && (project ?? first)) {
    const chosen = project ?? first;
    return (
      chosen && (
        <MailboxForm
          key={params.get("edit")}
          projects={projects}
          project={chosen}
          mailbox={mailbox}
          suggested={params.get("address") ?? ""}
          onClose={() => void navigate(settingsPath("mailboxes"), { replace: true })}
        />
      )
    );
  }
  const edit = (value: string) => setParams({ edit: value });
  return (
    <div className="space-y-8">
      {projects.map((item) => (
        <section key={item.slug}>
          <div className="mb-2 flex items-center justify-between gap-3">
            <h2 className="text-base font-semibold">{item.name}</h2>
            <Button
              size="sm"
              className="max-md:h-11"
              icon={<PlusIcon size={14} aria-hidden />}
              onClick={() => edit(item.slug)}
            >
              Add mailbox
            </Button>
          </div>
          {item.mailboxes.length > 0 ? (
            <ul className="divide-y divide-kumo-line rounded-lg border border-kumo-line">
              {item.mailboxes.map((entry) => (
                <MailboxCard
                  key={entry.uuid}
                  project={item}
                  mailbox={entry}
                  onEdit={() => edit(`${item.slug}/${entry.uuid}`)}
                />
              ))}
            </ul>
          ) : (
            <p className="rounded-lg border border-dashed border-kumo-line px-4 py-6 text-center text-sm text-kumo-subtle">
              No mailbox yet. Add an address to receive and send mail.
            </p>
          )}
        </section>
      ))}
    </div>
  );
}
