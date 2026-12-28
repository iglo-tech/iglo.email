// Adapted from listmonk static/admin/assets/js/main.js at 6fcd95f.
import '@knadh/oat';
import Alpine from '@alpinejs/csp';
import { I18n } from '@/assets/admin/js/i18n.js';
import { register as registerTable } from '@/assets/admin/js/table.js';
import { watchSession } from '@/assets/admin/js/session.js';
import * as u from '@/assets/admin/js/utils.js';
import { notifySignOut } from '@/web/sign-out';

// ==============================
// Private constants.
const storeName = 'admin';

// ========
// Private functions.
function setupAlpine() {
  // Register global store.
  if (!Alpine.store(storeName)) {
    Alpine.store(storeName, {
      loading: {},
    });
  }

  // Register reusable components.
  registerTable(i18n);

  // Register a global Alpine admin app bound to <body> for template helpers.
  Alpine.data('adminApp', () => ({
    isLoading,
    copyToClipboard: u.copyToClipboard,
    listAutocomplete,

    // What an expression cannot do itself in Alpine's CSP build: assign to a DOM element or reach
    // a global.
    setValue(el, value) {
      el.value = value;
    },
    asNumber: (value) => Number(value),
    round: (value) => Math.round(value),
    asParam: (value) => encodeURIComponent(value),
    pretty: (value) => JSON.stringify(value, null, 2),

    theme: localStorage.getItem('theme') || 'auto',

    setTheme(mode) {
      this.theme = mode;

      if (mode === 'auto') {
        localStorage.removeItem('theme');
        document.documentElement.style.colorScheme = '';
      } else {
        localStorage.setItem('theme', mode);
        document.documentElement.style.colorScheme = mode;
      }
    },

    async onLogout(loginURL) {
      const out = await endSessions().catch(() => null);
      if (out?.data !== true) {
        u.toast("Couldn't sign out. Please try again.", 'danger');
        return;
      }
      notifySignOut();
      window.location.href = out.redirect_url || loginURL;
    },
  }));
}

// Either logout ends both sessions on the instance origin. After a password
// change the session that made it may be the only one still valid.
async function endSessions() {
  const instance = csrfToken('instance_csrf');
  if (instance) {
    const response = await fetch('/api/instance/logout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': instance },
      body: JSON.stringify({ push_subscription: pushDevice() }),
    });
    if (response.ok) return response.json();
    if (response.status !== 401) return null;
  }
  const response = await fetch('/api/logout', {
    method: 'POST',
    headers: { 'X-CSRF-Token': csrfToken('csrf') },
  });
  return response.ok ? response.json() : null;
}

// Subscribe to the server's error event stream and toast server-side errors as
// they happen. The stream is only advertised (data-error-events on <body>) to
// users who have permission to read it.
function listenErrorEvents() {
  if (!document.body.hasAttribute('data-error-events')) {
    return;
  }

  // Extract the message out of `file.go:123: message` log lines.
  const reMatchLog = /(.+?)\.go:\d+:(.+?)$/im;
  const src = new EventSource(`${urls.api}/events?type=error`, { withCredentials: true });

  let numEv = 0;
  src.onmessage = (e) => {
    // Cap the number of toasts to not flood the UI on a burst of errors.
    if (numEv >= 50) {
      src.close();
      return;
    }
    numEv += 1;

    let d = null;
    try {
      d = JSON.parse(e.data);
    } catch {
      return;
    }

    if (!d || d.type !== 'error' || !d.message) {
      return;
    }

    const msg = reMatchLog.exec(d.message.trim());
    u.toast(msg ? msg[2].trim() : d.message, 'error');
  };
}

// The session's CSRF token: cookie-authenticated unsafe requests send it as a header. An instance
// page names its own cookie, `instance_csrf` (B139), so a project session's token is never sent there.
export function csrfToken(cookie) {
  const name = `${cookie || (typeof window !== 'undefined' && window._LM_CONFIG?.csrf_cookie) || 'csrf'}=`;
  const part = document.cookie.split('; ').find((c) => c.startsWith(name));
  return part ? part.slice(name.length) : '';
}

// The inbox keeps the registered device UUID on this origin. Storage may be disabled.
export function pushDevice() {
  try {
    return localStorage.getItem('iglo-inbox-push-device') || '';
  } catch {
    return '';
  }
}

// Return the global Alpine store.
function getStore() {
  return Alpine.store(storeName);
}


// ==============================
// Public constants.
export const urls = {
  api: '/api',
  admin: '/_/admin',
};

// Server config.
export const config = {
  ...((typeof window !== 'undefined' && window._LM_CONFIG) || {}),
};
export const { checkSession, markEdited } = watchSession(config.operator_id);

// Initialize i18n and attach it to utils.
export const i18n = new I18n((typeof window !== 'undefined' && window._LM_I18N) || {});
u.setI18n(i18n);


// ========
// Public functions.

// ListTag is the object used in the <ot-taginput> list selector.
export class ListTag {
  constructor(list) {
    Object.assign(this, list);
  }

  toString() {
    return this.name;
  }
}

// listAutocomplete populates the <ot-taginput> list selector's suggestions with lists.
export function listAutocomplete(el) {
  const ti = el.closest('ot-taginput');
  const chosen = new Set((ti ? ti.value : []).map((l) => l.id));
  const q = el.value.toLowerCase();

  el.list.replaceChildren(...(window._lists || [])
    .filter((l) => !chosen.has(l.id) && l.name.toLowerCase().includes(q))
    // Cap suggestions (so focusing with an empty input still shows a usable list of items).
    .slice(0, 10)
    .map((l) => {
      const o = new Option(l.name);
      o.data = new ListTag(l);
      return o;
    }));
}

// Returns true if the given named api() call is currently loading.
export function isLoading(name) {
  return getStore().loading[name] === true;
}

// JSON API-request helper. Shows a toast on errors and also sets the loading{} states
// for the given request name which can be used for loading spinners on the UI.
export async function api(name, uri, method, data) {
  getStore().loading[name] = true;

  return fetch(`${urls.api}${uri}`, {
    method: method || 'GET',
    body: data ? JSON.stringify(data) : null,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json; charset=utf-8',
      'X-CSRF-Token': csrfToken(),
    },
  }).then(async (resp) => {
    getStore().loading[name] = false;

    const out = await resp.json().catch(() => ({}));
    if (resp.ok) {
      return out.data;
    }
    if (out.code === 'invalid_credentials') {
      void checkSession();
    }

    // Throw with the server message; the single .catch below shows the toast.
    throw Object.assign(new Error(out.message || resp.statusText), { code: out.code });
  }).catch((err) => {
    getStore().loading[name] = false;
    u.toast(err.message, 'danger');
    throw err;
  });
}

// ========
(() => {
  // Show a toast if there's a reload-toast in sessionStorage.
  const toast = sessionStorage.getItem('reload-toast');
  if (toast) {
    try {
      u.toast(...Object.values(JSON.parse(toast)));
    } catch (err) { }
    sessionStorage.removeItem('reload-toast');
  }

  // Initialize Alpine after everything else is loaded.
  window.Alpine = Alpine;
  document.addEventListener('alpine:init', setupAlpine, { once: true });
  if (document.readyState === 'complete') {
    Alpine.start();
  } else {
    document.addEventListener('DOMContentLoaded', () => Alpine.start(), { once: true });
  }

  listenErrorEvents();
})();
