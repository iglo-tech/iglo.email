// Only the server can say whether the current page can still be opened (D215).
import { watchSignOut } from '@/web/sign-out';

export function watchSession(operator) {
  let edited = false;
  const markEdited = () => {
    edited = true;
  };
  const changed = (event) => {
    // Oat loads tags silently. Only adds and removals emit input on the host,
    // and removing a badge also removes its focused button.
    // The text editors also emit input on load, before they have focus.
    if (event.isTrusted
      || (event.type === 'input' && event.target.localName === 'ot-taginput')
      || event.target.matches?.('code-editor:focus-within, richtext-editor:focus-within')) {
      markEdited();
    }
  };
  document.addEventListener('input', changed, true);
  document.addEventListener('change', changed, true);

  let dialog;
  let pending;
  // The modal makes the form inert, but key events still reach window-level editor shortcuts.
  document.addEventListener('keydown', (event) => {
    if (!dialog) return;
    event.stopPropagation();
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
    }
  });
  const check = async (manual = false) => {
    pending?.abort();
    const request = new AbortController();
    pending = request;
    const response = await fetch(location.href, {
      method: 'HEAD',
      headers: operator ? { 'X-Iglo-Email-Page-User': operator } : {},
      cache: 'no-store',
      redirect: 'manual',
      signal: request.signal,
    }).catch(() => null);
    if (request.signal.aborted) {
      return;
    }
    if (response?.status === 200 && response.headers.get('Content-Type')?.startsWith('text/html')) {
      dialog?.close();
      dialog?.remove();
      dialog = null;
      return;
    }
    if (dialog && manual) {
      dialog.querySelector('[role=alert]').hidden = false;
    }
    if (dialog || !(response?.type === 'opaqueredirect' || response?.status === 412 || response?.status === 403)) {
      return;
    }
    if (!edited) {
      location.reload();
      return;
    }
    // Keep editors and their unsaved text in memory, behind an opaque, modal screen.
    const template = document.getElementById('session-dialog-template');
    dialog = template.content.firstElementChild.cloneNode(true);
    dialog.querySelector('a').href = location.href;
    dialog.querySelector('button').addEventListener('click', () => check(true));
    dialog.addEventListener('cancel', (event) => event.preventDefault());
    // Oat's document handler closes dialogs on a backdrop tap without firing cancel.
    dialog.addEventListener('touchstart', (event) => event.stopPropagation());
    document.body.appendChild(dialog);
    dialog.showModal();
  };
  watchSignOut(() => check());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      void check();
    }
  });
  window.addEventListener('online', () => check());
  return { checkSession: check, markEdited };
}
