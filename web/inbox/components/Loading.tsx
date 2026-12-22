import { Button, Loader } from "@cloudflare/kumo";
import { errorText } from "@/web/inbox/lib/api";

export function Loading({ label }: { readonly label: string }) {
  return (
    <div className="grid h-40 place-items-center">
      <Loader aria-label={label} />
    </div>
  );
}

export function LoadError({
  error,
  onRetry,
}: {
  readonly error: unknown;
  readonly onRetry: () => void;
}) {
  return (
    <div role="alert" className="flex flex-col items-center gap-3 py-12 text-center">
      <p className="max-w-xs text-sm text-kumo-subtle">{errorText(error)}</p>
      <Button className="max-md:h-11" onClick={onRetry}>
        Try again
      </Button>
    </div>
  );
}
