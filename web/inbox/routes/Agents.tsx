// Tokens for the inbox's MCP endpoint (D221).
import { Banner, Button, Input, useKumoToastManager } from "@cloudflare/kumo";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { FormEvent } from "react";
import type { AgentToken, AgentTokenCreated } from "@/inbox/types";
import { ConfirmDialog } from "@/web/inbox/components/ConfirmDialog";
import { LoadError, Loading } from "@/web/inbox/components/Loading";
import { active } from "@/web/inbox/lib/access";
import { api, errorText } from "@/web/inbox/lib/api";
import { messageDate } from "@/web/inbox/lib/format";
import { keys } from "@/web/inbox/lib/queries";

const address = () => `${location.origin}/api/instance/inbox/mcp`;

function Copyable({ label, value }: { readonly label: string; readonly value: string }) {
  const toasts = useKumoToastManager();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      toasts.add({ title: "Copied" });
    } catch {
      toasts.add({ title: "It couldn't be copied", description: "Select the text and copy it." });
    }
  };
  return (
    <div className="flex items-end gap-2">
      <div className="min-w-0 flex-1">
        <Input
          label={label}
          readOnly
          value={value}
          className="w-full font-mono max-md:h-11"
          onFocus={(event) => event.currentTarget.select()}
        />
      </div>
      <Button className="max-md:h-11" aria-label={`Copy: ${label}`} onClick={() => void copy()}>
        Copy
      </Button>
    </div>
  );
}

export function AgentSettings() {
  const client = useQueryClient();
  const toasts = useKumoToastManager();
  const isShared = active();
  const tokens = useQuery({
    queryKey: keys.agentTokens,
    queryFn: api.agentTokens,
    enabled: isShared,
  });
  const [name, setName] = useState("");
  const [isBusy, setBusy] = useState(false);
  const [created, setCreated] = useState<AgentTokenCreated | null>(null);
  const [doomed, setDoomed] = useState<AgentToken | null>(null);
  const refresh = () => void client.invalidateQueries({ queryKey: keys.agentTokens });
  const fail = (error: unknown) =>
    void toasts.add({
      title: "That didn't work",
      description: errorText(error),
      variant: "error",
    });

  const create = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try {
      setCreated(await api.createAgentToken(name));
      setName("");
    } catch (error) {
      fail(error);
    }
    setBusy(false);
    refresh();
  };
  const revoke = async (token: AgentToken) => {
    try {
      await api.revokeAgentToken(token.uuid);
      setCreated((shown) => (shown?.uuid === token.uuid ? null : shown));
    } catch (error) {
      fail(error);
    }
    refresh();
  };

  if (!isShared) {
    return (
      <Banner
        variant="secondary"
        description="AI agents connect to the shared inbox. This server still keeps mail per project."
      />
    );
  }
  return (
    <div className="space-y-8">
      <section className="space-y-3">
        <h2 className="text-base font-semibold">Connect an AI agent</h2>
        <p className="text-sm text-kumo-subtle">
          An agent with a token can read the mail in every mailbox, write drafts, mark mail as read
          and archive it. It can't send anything or delete mail: you look at its drafts here and
          send them yourself.
        </p>
        <Copyable label="MCP address" value={address()} />
        <form className="flex items-end gap-2" onSubmit={(event) => void create(event)}>
          <div className="min-w-0 flex-1">
            <Input
              label="Name of the new token"
              placeholder="Laptop"
              value={name}
              maxLength={100}
              required
              className="w-full max-md:h-11"
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <Button type="submit" variant="primary" className="max-md:h-11" loading={isBusy}>
            Create token
          </Button>
        </form>
        {created && (
          <div className="space-y-3 rounded-lg border border-kumo-line p-4" role="status">
            <p className="text-sm">
              Copy the token of <strong>{created.name}</strong> now. It isn't shown again.
            </p>
            <Copyable label="Token" value={created.token} />
            <Copyable
              label="Command for Claude Code"
              value={`claude mcp add --scope user --transport http iglo-inbox ${address()} --header "Authorization: Bearer ${created.token}"`}
            />
          </div>
        )}
      </section>
      <section>
        <h2 className="mb-2 text-base font-semibold">Tokens</h2>
        {tokens.isPending ? (
          <Loading label="Loading the tokens" />
        ) : tokens.isError ? (
          <LoadError error={tokens.error} onRetry={() => void tokens.refetch()} />
        ) : tokens.data.length === 0 ? (
          <p className="text-sm text-kumo-subtle">None yet.</p>
        ) : (
          <ul className="divide-y divide-kumo-line rounded-lg border border-kumo-line">
            {tokens.data.map((token) => (
              <li
                key={token.uuid}
                className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3 text-sm"
              >
                <div className="min-w-0 flex-1 basis-52">
                  <p className="font-medium break-words">{token.name}</p>
                  <p className="text-kumo-subtle">
                    Created {messageDate(token.created_at)} ·{" "}
                    {token.last_used_at
                      ? `last used ${messageDate(token.last_used_at)}`
                      : "never used"}
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  className="max-md:h-11"
                  aria-label={`Revoke ${token.name}`}
                  onClick={() => setDoomed(token)}
                >
                  Revoke
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>
      <ConfirmDialog
        isOpen={doomed !== null}
        title={`Revoke ${doomed?.name ?? "this token"}?`}
        confirm="Revoke"
        isDestructive
        onClose={() => setDoomed(null)}
        onConfirm={async () => {
          if (doomed) {
            await revoke(doomed);
          }
        }}
      >
        Every agent that uses it loses access at once.
      </ConfirmDialog>
    </div>
  );
}
