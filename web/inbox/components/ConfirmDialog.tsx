import { Button, Dialog } from "@cloudflare/kumo";
import { useState } from "react";
import type { ReactNode } from "react";

interface ConfirmDialogProps {
  readonly isOpen: boolean;
  readonly title: string;
  readonly children: ReactNode;
  readonly confirm: string;
  readonly isDestructive?: boolean;
  /** Once confirmed it can't be called off, so it stays open until it is over. */
  readonly isFinal?: boolean;
  readonly onConfirm: () => Promise<void> | void;
  readonly onClose: () => void;
}

export function ConfirmDialog({
  isOpen,
  title,
  children,
  confirm,
  isDestructive = false,
  isFinal = false,
  onConfirm,
  onClose,
}: ConfirmDialogProps) {
  const [isBusy, setBusy] = useState(false);
  const isHeld = isFinal && isBusy;
  const run = async () => {
    setBusy(true);
    await onConfirm();
    setBusy(false);
    onClose();
  };
  return (
    <Dialog.Root
      role="alertdialog"
      open={isOpen}
      onOpenChange={(open) => {
        if (!open && !isHeld) {
          onClose();
        }
      }}
    >
      <Dialog size="sm" className="p-6">
        <Dialog.Title className="mb-2 text-base font-semibold">{title}</Dialog.Title>
        <Dialog.Description
          className="mb-6 text-sm text-kumo-subtle"
          render={<div>{children}</div>}
        />
        <div className="flex justify-end gap-2">
          <Button variant="secondary" className="max-md:h-11" disabled={isHeld} onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant={isDestructive ? "destructive" : "primary"}
            className="max-md:h-11"
            loading={isBusy}
            onClick={() => void run()}
          >
            {confirm}
          </Button>
        </div>
      </Dialog>
    </Dialog.Root>
  );
}
