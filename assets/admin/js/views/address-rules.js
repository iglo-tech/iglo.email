// Native (B186, D206): the instance's address rules and a one-address check, read from and written
// to /api/address-rules and /api/validate.
import Alpine from '@alpinejs/csp';
import { pageLinks, pageQuery, read } from '@/assets/admin/js/listing.js';
import { api } from '@/assets/admin/js/main.js';
import * as u from '@/assets/admin/js/utils.js';

const pageKeys = ['page', 'action', 'query'];
const urlParams = new URLSearchParams(window.location.search);

function component() {
  return {
    rules: [],
    page: { total: null, per_page: 0 },
    pages: [],
    loading: true,
    error: '',
    form: { value: '', action: 'block', note: '' },
    check: { email: '', verdict: null },

    init() {
      this.fetchPage();
    },

    async fetchPage() {
      try {
        const data = await read(`/address-rules?${pageQuery(urlParams, pageKeys)}`);
        this.rules = data.results || [];
        this.page = data;
        this.pages = pageLinks(urlParams, data.page, data.per_page, data.total);
      } catch (e) {
        this.error = e.message;
      }
      this.loading = false;
    },

    niceDate: u.niceDate,

    actionClass(action) {
      return action === 'block' ? 'status-blocklisted' : 'status-enabled';
    },

    verdictText() {
      const v = this.check.verdict;
      if (!v) {
        return '';
      }
      return v.valid ? 'Valid' : `Refused: ${v.reasons.join(', ')}`;
    },

    checksText() {
      const v = this.check.verdict;
      if (!v) {
        return '';
      }
      return Object.entries(v.checks).map(([name, state]) => `${name}: ${state}`).join(' · ');
    },

    async onAdd() {
      if (!this.form.value.trim()) {
        return;
      }
      const rule = await api('rules', '/address-rules', 'POST', this.form);
      u.reload({ message: `${rule.action === 'block' ? 'Blocked' : 'Allowed'} ${rule.value}` });
    },

    async onDelete(id, value) {
      if (!(await u.confirm())) {
        return;
      }
      await api('rules', `/address-rules/${id}`, 'DELETE');
      u.reload({ message: `Removed ${value}` });
    },

    async onCheck() {
      if (!this.check.email.trim()) {
        return;
      }
      this.check.verdict = await api('validate', '/validate', 'POST', { email: this.check.email });
    },
  };
}

document.addEventListener('alpine:init', () => {
  Alpine.data('addressRulesView', component);
}, { once: true });
