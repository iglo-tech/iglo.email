// The one switch every inbox route is behind (docs/design/16-inbox.md, section 7). The instance asks
// here before it routes a request, so a route added later is covered without knowing about it.
import type { InstanceSettingsReader } from "@/settings/instance";
import { routingPath } from "@/server/router";
import { HttpError } from "@/server/response";

const INBOX = /^\/(?:_\/inbox|api\/inbox|api\/instance\/(?:inbox|push))(?:\/|$)/;
const INTAKE = "/webhooks/service/ses/inbound";
/** "Check connection" is how the inbox is set up before it is turned on. */
const CHECK = "/api/instance/inbox/check";

export const inboxOn = (settings: Pick<InstanceSettingsReader, "read">) =>
  settings.read()["inbox.enabled"] === true;

/** Whether a path is there only while the inbox is on. It is read as the router will read it. */
export function needsInbox(pathname: string) {
  const path = routingPath(pathname) ?? pathname;
  return path !== CHECK && (path === INTAKE || INBOX.test(path));
}
/** What an unknown API route answers, before any login: nothing tells the two apart. */
export const inboxOff = () => new HttpError(404, "404 unknown endpoint");
