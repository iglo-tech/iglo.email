// Whether the server runs a newer release than this window. The page names its hashed script, so
// another name there means another build.
const SCRIPT = /src="(\/_\/inbox\/static\/main-[^"]+\.js)"/;

const running = () =>
  document.querySelector<HTMLScriptElement>('script[type="module"][src]')?.getAttribute("src");

export async function hasNewRelease(): Promise<boolean> {
  try {
    const response = await fetch("/_/inbox", { cache: "no-store", redirect: "error" });
    const offered = SCRIPT.exec(await response.text())?.[1];
    return offered !== undefined && offered !== running();
  } catch {
    // Offline: the next look finds out.
    return false;
  }
}
