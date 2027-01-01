// Whether two hosts belong to the same owner, near enough without the public suffix list. The app
// bundles this file, so it imports nothing.
const COUNTRY_GROUPS =
  /^(?:co|com|net|org|gov|edu|ac|info|biz|mil|ne|or|go|gob|gouv|nom|waw|warszawa|krakow|wroclaw)$/;
/** Domains under which anybody gets a name of their own, by the host that gives them out. */
const SHARED = new Set(
  `github.io gitlab.io pages.dev workers.dev r2.dev web.app firebaseapp.com appspot.com
googleusercontent.com herokuapp.com netlify.app vercel.app onrender.com fly.dev surge.sh
azurewebsites.net azurestaticapps.net windows.net cloudfront.net amazonaws.com amplifyapp.com
blogspot.com wordpress.com wixsite.com weebly.com webflow.io framer.app notion.site myshopify.com
square.site sharepoint.com onmicrosoft.com ngrok.io ngrok.app trycloudflare.com glitch.me
replit.app lovable.app`.split(/\s+/),
);

function site(host: string): string {
  const labels = host.replace(/\.$/, "").split(".");
  const isGrouped = labels.at(-1)?.length === 2 && COUNTRY_GROUPS.test(labels.at(-2) ?? "");
  return labels.slice(isGrouped || SHARED.has(labels.slice(-2).join(".")) ? -3 : -2).join(".");
}
export const sameSite = (a: string, b: string) => site(a) === site(b);
