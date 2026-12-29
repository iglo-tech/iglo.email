import { Button } from "@cloudflare/kumo";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmDialog } from "@/web/inbox/components/ConfirmDialog";
import { Loading, LoadError } from "@/web/inbox/components/Loading";
import { active, revoke } from "@/web/inbox/lib/access";
import { api, errorText } from "@/web/inbox/lib/api";
import type { Registry } from "@/web/inbox/lib/api";
import { domainOf } from "@/web/inbox/lib/format";
import { useMailboxes } from "@/web/inbox/lib/queries";

export function DomainSettings() {
  const registry = useQuery({ queryKey: ["domain-mappings"], queryFn: api.registry });
  if (registry.isError) {
    return <LoadError error={registry.error} onRetry={() => void registry.refetch()} />;
  }
  if (!registry.data) {
    return <Loading label="Loading domain assignments" />;
  }
  return (
    <Assignments
      key={registry.data.revision}
      registry={registry.data}
      reload={() => void registry.refetch()}
    />
  );
}

// Match the registry's ASCII key before showing who would lose access, including for IDNs.
function domainKey(value: string) {
  const url = "https://" + value;
  if (!value || /[^a-zA-Z0-9.\-\u0080-\u{10ffff}]/u.test(value) || !URL.canParse(url)) {
    return "";
  }
  return new URL(url).hostname.replace(/\.$/, "");
}
function Assignments({
  registry,
  reload,
}: {
  readonly registry: Registry;
  readonly reload: () => void;
}) {
  const { mappings, projects, revision, staged } = registry;
  const editable = active() && staged === false;
  const boxes = useMailboxes(active() ? "" : null);
  const assigned = new Map(mappings.map((item) => [item.domain, item.project_id]));
  const domains = [
    ...new Set([
      ...assigned.keys(),
      ...(boxes.data ?? [])
        .flatMap((box) => [
          domainOf(box.address),
          box.catch_all_domain,
          ...box.aliases.map((alias) => domainOf(alias.address)),
        ])
        .filter((item): item is string => Boolean(item)),
    ]),
  ].sort();
  const [domain, setDomain] = useState("");
  const [target, setTarget] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState("");
  const name = (id: string | null | undefined) =>
    projects.find((item) => item.id === id)?.slug ?? "Unassigned";
  const key = domainKey(domain);
  const previous = assigned.get(key);
  const choose = (value: string) => {
    setDomain(value);
    setTarget(assigned.get(domainKey(value)) ?? "");
    setError("");
  };
  const save = async () => {
    try {
      await api.assign({ revision, mappings: [{ domain: key, project_id: target || null }] });
      revoke();
    } catch (error_) {
      setError(errorText(error_));
    }
  };
  const field =
    "block w-full min-w-0 rounded-md border border-kumo-line bg-kumo-base p-2 text-sm max-md:h-11";
  return (
    <section className="space-y-4 text-sm">
      <h2 className="text-base font-semibold">Domain access</h2>
      <p>
        Assignments control access to past and future mail. Changing a project leaves delivery
        routes and files in place. Unassigned mail stays with the owner.
      </p>
      {!editable && (
        <p role="status">Assignments are read-only until inbox migration is complete.</p>
      )}
      {projects.length === 0 && <p>No projects. Only the owner can access mail.</p>}
      {boxes.isError && <LoadError error={boxes.error} onRetry={() => void boxes.refetch()} />}
      {domains.length > 0 ? (
        <ul className="divide-y divide-kumo-line border-y border-kumo-line">
          {domains.map((value) => (
            <li key={value} className="flex flex-wrap gap-2 items-center py-3">
              <span className="flex-1 min-w-28 wrap-anywhere">{value}</span>
              <span className="text-kumo-subtle wrap-anywhere">{name(assigned.get(value))}</span>
              {editable && projects.length > 0 && (
                <Button
                  size="sm"
                  className="max-md:h-11"
                  aria-label={"Edit " + value}
                  onClick={() => {
                    choose(value);
                    document.getElementById("domain")?.focus();
                  }}
                >
                  Edit
                </Button>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p>No domains assigned.</p>
      )}
      {editable && projects.length > 0 && (
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            setConfirm(true);
          }}
        >
          <label className="block">
            Local domain
            <input
              id="domain"
              required
              className={field}
              placeholder="example.org"
              value={domain}
              onChange={(event) => choose(event.target.value.trim().toLowerCase())}
            />
          </label>
          <label className="block">
            Project
            <select
              className={field}
              value={target}
              onChange={(event) => setTarget(event.target.value)}
            >
              <option value="">Unassigned</option>
              {projects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.slug}
                </option>
              ))}
            </select>
          </label>
          <Button type="submit" disabled={!key || target === (previous ?? "")}>
            Review change
          </Button>
          {error && (
            <p role="alert">
              {error}{" "}
              <button type="button" className="underline" onClick={reload}>
                Reload assignments
              </button>
            </p>
          )}
          <ConfirmDialog
            isOpen={confirm}
            isFinal
            onClose={() => setConfirm(false)}
            title={
              previous && target
                ? "Transfer domain access?"
                : target
                  ? "Share mail history?"
                  : "Remove project access?"
            }
            confirm={target ? "Confirm assignment" : "Remove access"}
            onConfirm={save}
          >
            <p className="mb-3 wrap-anywhere">
              {key} · {name(previous)} → {name(target)}
            </p>
            {previous && (
              <p>
                {name(previous)} will immediately lose access to mail that depends on this domain.
              </p>
            )}
            {target ? (
              <p>
                {name(target)} will immediately see eligible past and future messages, including
                their attachments. Review this disclosure before confirming.
              </p>
            ) : (
              <p>Only the owner will have access to this mail.</p>
            )}
          </ConfirmDialog>
        </form>
      )}
    </section>
  );
}
