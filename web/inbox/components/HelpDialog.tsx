import { Dialog } from "@cloudflare/kumo";
import { XIcon } from "@phosphor-icons/react";
import { IconButton } from "@/web/inbox/components/IconButton";
import { SHORTCUTS } from "@/web/inbox/state/shortcuts";
import { useUI } from "@/web/inbox/state/ui";

const isMac = /Mac|iPhone|iPad/.test(navigator.userAgent);

export function HelpDialog() {
  const { isHelpOpen, setHelp } = useUI();
  return (
    <Dialog.Root open={isHelpOpen} onOpenChange={setHelp}>
      <Dialog size="lg" className="max-h-[90dvh] overflow-y-auto p-6">
        <div className="mb-4 flex items-center justify-between">
          <Dialog.Title className="text-base font-semibold">Keyboard shortcuts</Dialog.Title>
          <IconButton
            label="Close"
            icon={XIcon}
            hasTooltip={false}
            onClick={() => setHelp(false)}
          />
        </div>
        <div className="grid gap-x-10 gap-y-6 md:grid-cols-2">
          {SHORTCUTS.map((group) => (
            <section key={group.title} className="break-inside-avoid">
              <h3 className="mb-2 text-sm font-semibold text-kumo-default">{group.title}</h3>
              <dl className="space-y-1.5 text-sm">
                {group.keys.map(([key, text]) => (
                  <div key={key} className="flex items-center justify-between gap-4">
                    <dt className="text-kumo-subtle">{text}</dt>
                    <dd className="flex gap-1">
                      {key.split(" ").map((part) => (
                        <kbd
                          key={part}
                          className="min-w-6 rounded border border-kumo-line bg-kumo-recessed px-1.5 py-0.5 text-center font-sans text-xs text-kumo-default"
                        >
                          {part === "Ctrl" && isMac ? "⌘" : part}
                        </kbd>
                      ))}
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
      </Dialog>
    </Dialog.Root>
  );
}
