// Native (B191b, D207): Alpine.js CSP component and Chart.js volume chart for /_/admin/deliverability.
import Alpine from '@alpinejs/csp';
import Chart from 'chart.js/auto';
import { read } from '@/assets/admin/js/listing.js';
import * as u from '@/assets/admin/js/utils.js';

function isoDate(d) {
  return d.toISOString().slice(0, 10);
}

function pct(rate, digits = 2) {
  return `${((rate || 0) * 100).toFixed(digits)}%`;
}

function num(value) {
  return Number(value || 0).toLocaleString();
}

function levelBadge(level) {
  if (level === 'pause') return 'deliverability-pause';
  if (level === 'review') return 'deliverability-review';
  if (level === 'warning') return 'deliverability-warning';
  return 'deliverability-ok';
}

function levelLabel(level) {
  if (level === 'pause') return 'Pause risk';
  if (level === 'review') return 'Under review';
  if (level === 'warning') return 'Warning';
  return 'OK';
}

let volumeChart = null;

function renderChart(series) {
  const canvas = document.getElementById('deliverability-volume-chart');
  if (!canvas) {
    return;
  }
  if (volumeChart) {
    volumeChart.destroy();
    volumeChart = null;
  }
  const rows = series || [];
  Chart.defaults.font.family = "'Geist', sans-serif";
  volumeChart = new Chart(canvas, {
    type: 'bar',
    data: {
      labels: rows.map((r) => r.bucket),
      datasets: [
        { label: 'Sent', data: rows.map((r) => r.sent), backgroundColor: 'rgba(0, 85, 212, 0.35)', borderColor: '#0055d4', borderWidth: 1 },
        { label: 'Delivered', data: rows.map((r) => r.delivered), backgroundColor: 'rgba(16, 185, 129, 0.45)', borderColor: '#10b981', borderWidth: 1 },
        { label: 'Opened', data: rows.map((r) => r.opened), backgroundColor: 'rgba(99, 102, 241, 0.45)', borderColor: '#6366f1', borderWidth: 1 },
        { label: 'Bounced', data: rows.map((r) => r.bounced), backgroundColor: 'rgba(239, 68, 68, 0.6)', borderColor: '#ef4444', borderWidth: 1 },
        { label: 'Complained', data: rows.map((r) => r.complained), backgroundColor: 'rgba(245, 158, 11, 0.7)', borderColor: '#f59e0b', borderWidth: 1 },
      ],
    },
    options: {
      animation: false,
      responsive: true,
      maintainAspectRatio: false,
      scales: {
        x: { grid: { display: false } },
        y: { beginAtZero: true, ticks: { precision: 0 } },
      },
    },
  });
}

function component() {
  const today = new Date();
  const weekAgo = new Date(today.getTime() - 7 * 86_400_000);
  return {
    from: isoDate(weekAgo),
    to: isoDate(today),
    unit: 'day',
    kind: '',
    error: '',
    ingestionLoaded: false,
    ingestion: { last_event_at: null, stale: false, stale_hours: 24 },
    rep: { project: null, account: null },
    overview: null,
    domainBy: 'recipient',
    domains: [],
    messages: [],
    msgTotal: 0,
    msgPage: 1,
    msgPerPage: 25,
    msgStatus: '',
    msgQuery: '',
    problems: [],
    recipientEmail: '',
    recipientData: null,
    recipientError: '',
    timeline: null,

    init() {
      this.loadStatic();
      this.reloadAll();
    },

    async loadStatic() {
      try {
        const [ing, rep] = await Promise.all([
          read('/deliverability/ingestion'),
          read('/deliverability/reputation'),
        ]);
        this.ingestion = ing;
        this.ingestionLoaded = true;
        this.rep = rep;
      } catch (e) {
        this.error = e.message;
      }
    },

    rangeParams() {
      const p = new URLSearchParams();
      if (this.from) p.set('from', this.from);
      if (this.to) p.set('to', this.to);
      if (this.kind) p.set('kind', this.kind);
      return p;
    },

    async reloadAll() {
      this.error = '';
      this.msgPage = 1;
      await Promise.all([
        this.loadOverview(),
        this.loadDomains(),
        this.loadMessages(),
        this.loadProblems(),
      ]);
    },

    setPreset(days) {
      const now = new Date();
      const start = new Date(now.getTime() - days * 86_400_000);
      this.from = isoDate(start);
      this.to = isoDate(now);
      if (days <= 1) {
        this.unit = 'hour';
      } else if (days > 14 && this.unit === 'hour') {
        this.unit = 'day';
      }
      this.reloadAll();
    },

    applyRange() {
      this.reloadAll();
    },

    async loadOverview() {
      try {
        const p = this.rangeParams();
        p.set('unit', this.unit);
        const data = await read(`/deliverability/overview?${p.toString()}`);
        this.overview = data;
        renderChart(data.series);
      } catch (e) {
        this.error = e.message;
      }
    },

    setDomainBy(by) {
      this.domainBy = by;
      this.loadDomains();
    },

    async loadDomains() {
      try {
        const p = this.rangeParams();
        p.set('by', this.domainBy);
        p.set('limit', '50');
        const data = await read(`/deliverability/domains?${p.toString()}`);
        this.domains = data.results || [];
      } catch (e) {
        this.error = e.message;
      }
    },

    searchMessages() {
      this.msgPage = 1;
      this.loadMessages();
    },

    async loadMessages() {
      try {
        const p = this.rangeParams();
        if (this.msgStatus) p.set('status', this.msgStatus);
        if (this.msgQuery.trim()) p.set('query', this.msgQuery.trim());
        p.set('page', String(this.msgPage));
        p.set('per_page', String(this.msgPerPage));
        const data = await read(`/deliverability/messages?${p.toString()}`);
        this.messages = data.results || [];
        this.msgTotal = data.total || 0;
      } catch (e) {
        this.error = e.message;
      }
    },

    prevPage() {
      if (this.msgPage > 1) {
        this.msgPage -= 1;
        this.loadMessages();
      }
    },

    nextPage() {
      if (!this.isLastPage) {
        this.msgPage += 1;
        this.loadMessages();
      }
    },

    async loadProblems() {
      try {
        const p = new URLSearchParams();
        if (this.from) p.set('from', this.from);
        if (this.to) p.set('to', this.to);
        p.set('limit', '50');
        const data = await read(`/deliverability/problems?${p.toString()}`);
        this.problems = data.results || [];
      } catch (e) {
        this.error = e.message;
      }
    },

    async lookupRecipient() {
      this.recipientError = '';
      const email = this.recipientEmail.trim();
      if (!email) return;
      try {
        const p = new URLSearchParams({ email, limit: '50' });
        this.recipientData = await read(`/deliverability/recipient?${p.toString()}`);
      } catch (e) {
        this.recipientError = e.message;
        this.recipientData = null;
      }
    },

    inspectRecipient(email) {
      this.recipientEmail = email;
      this.lookupRecipient();
    },

    async openTimeline(id) {
      try {
        this.timeline = await read(`/deliverability/messages/${id}`);
        this.$refs.timelineDialog.showModal();
      } catch (e) {
        this.error = e.message;
      }
    },

    closeTimeline() {
      this.$refs.timelineDialog.close();
    },

    // Formatters & computed properties for Alpine CSP.
    num,
    formatDate(iso) {
      return iso ? u.niceDate(iso, true) : '-';
    },

    get exportUrl() {
      const p = this.rangeParams();
      if (this.msgStatus) p.set('status', this.msgStatus);
      if (this.msgQuery.trim()) p.set('query', this.msgQuery.trim());
      return `/api/deliverability/export?${p.toString()}`;
    },

    get reputationVolumeLabel() {
      if (!this.rep.project) return '';
      return `${num(this.rep.project.sent)} sent in project`;
    },

    get bounceLevelClass() {
      return levelBadge(this.rep.project?.bounce?.level);
    },
    get bounceLevelLabel() {
      return levelLabel(this.rep.project?.bounce?.level);
    },
    get bounceRateText() {
      return pct(this.rep.project?.bounce?.rate, 2);
    },
    get bounceBarStyle() {
      const rate = this.rep.project?.bounce?.rate || 0;
      const width = Math.min(100, (rate / 0.1) * 100);
      return `width: ${width.toFixed(1)}%`;
    },
    get bounceCountText() {
      const b = this.rep.project?.bounce;
      return b ? `${num(b.count)} hard bounces` : '';
    },
    get bounceThresholdsText() {
      const b = this.rep.project?.bounce;
      return b ? `Warn ${pct(b.warning, 1)} · Review 5% · Pause 10%` : 'Review 5% · Pause 10%';
    },

    get complaintLevelClass() {
      return levelBadge(this.rep.project?.complaint?.level);
    },
    get complaintLevelLabel() {
      return levelLabel(this.rep.project?.complaint?.level);
    },
    get complaintRateText() {
      return pct(this.rep.project?.complaint?.rate, 3);
    },
    get complaintBarStyle() {
      const rate = this.rep.project?.complaint?.rate || 0;
      const width = Math.min(100, (rate / 0.005) * 100);
      return `width: ${width.toFixed(1)}%`;
    },
    get complaintCountText() {
      const c = this.rep.project?.complaint;
      return c ? `${num(c.count)} complaints` : '';
    },
    get complaintThresholdsText() {
      const c = this.rep.project?.complaint;
      return c ? `Warn ${pct(c.warning, 2)} · Review 0.1% · Pause 0.5%` : 'Review 0.1% · Pause 0.5%';
    },

    get accountSummaryText() {
      const a = this.rep.account;
      if (!a) return '';
      return `Account-wide (7d): ${num(a.sent)} sent · Hard bounce ${pct(a.bounce.rate, 2)} (${levelLabel(a.bounce.level)}) · Complaint ${pct(a.complaint.rate, 3)} (${levelLabel(a.complaint.level)})`;
    },

    get kpiSent() {
      return num(this.overview?.totals?.sent);
    },
    get kpiCost() {
      const c = this.overview?.cost;
      return c ? `Est. $${Number(c.estimated || 0).toFixed(4)} ($${c.per_1000}/1k)` : '';
    },
    get kpiDelivered() {
      return num(this.overview?.totals?.delivered);
    },
    get kpiDeliveryRate() {
      return pct(this.overview?.rates?.delivery, 1);
    },
    get kpiOpened() {
      return num(this.overview?.totals?.opened);
    },
    get kpiOpenRate() {
      return pct(this.overview?.rates?.open, 1);
    },
    get kpiClicked() {
      return num(this.overview?.totals?.clicked);
    },
    get kpiClickRate() {
      return pct(this.overview?.rates?.click, 1);
    },
    get kpiHardBounced() {
      return num(this.overview?.totals?.hard_bounced);
    },
    get kpiHardBounceRate() {
      return pct(this.overview?.rates?.hard_bounce, 2);
    },
    get kpiSoftDelayed() {
      const t = this.overview?.totals;
      return t ? `${num(t.soft_bounced)} / ${num(t.delayed)}` : '0 / 0';
    },
    get kpiSoftBounceRate() {
      return `${pct(this.overview?.rates?.soft_bounce, 2)} soft`;
    },
    get kpiComplained() {
      return num(this.overview?.totals?.complained);
    },
    get kpiComplaintRate() {
      return pct(this.overview?.rates?.complaint, 3);
    },
    get kpiRejectedFailed() {
      const t = this.overview?.totals;
      return t ? `${num(t.rejected)} / ${num(t.failed)}` : '0 / 0';
    },

    get recipientTabClass() {
      return this.domainBy === 'recipient' ? '' : 'outline';
    },
    get senderTabClass() {
      return this.domainBy === 'sender' ? '' : 'outline';
    },
    domainHardBounce(d) {
      const rate = d.sent ? ` (${pct(d.hard_bounced / d.sent, 1)})` : '';
      return `${num(d.hard_bounced)}${rate}`;
    },

    get messagesCountLabel() {
      return `(${num(this.msgTotal)})`;
    },
    get isLastPage() {
      return this.msgPage * this.msgPerPage >= this.msgTotal;
    },
    get pageLabel() {
      const pages = Math.max(1, Math.ceil(this.msgTotal / this.msgPerPage));
      return `Page ${this.msgPage} of ${pages}`;
    },
    statusClass(m) {
      if (m.status === 'complained' || (m.status === 'bounced' && m.bounce_type === 'hard') || m.status === 'rejected' || m.status === 'failed') {
        return 'deliverability-pause';
      }
      if (m.status === 'bounced' || m.status === 'delayed') {
        return 'deliverability-warning';
      }
      if (m.status === 'delivered') {
        return 'deliverability-ok';
      }
      return '';
    },
    statusText(m) {
      if (m.status === 'bounced' && m.bounce_type) {
        return `${m.bounce_type} bounce`;
      }
      return m.status;
    },
    engagementText(m) {
      return `${m.opens || 0} / ${m.clicks || 0}`;
    },

    get recipientSummary() {
      const d = this.recipientData;
      if (!d) return '';
      const t = d.totals;
      return `${d.email}: ${num(t.sent)} sent · ${num(t.delivered)} delivered · ${num(t.opened)} opened · ${num(t.hard_bounced)} hard bounce · ${num(t.complained)} complained`;
    },

    get timelineTitle() {
      return this.timeline ? `Message timeline · ${this.timeline.message.recipient}` : 'Timeline';
    },
    get timelineMeta() {
      const m = this.timeline?.message;
      if (!m) return '';
      return `SES ID: ${m.ses_id} · Type: ${m.kind} · Subject: ${m.subject || '-'}`;
    },
    hasDetail(ev) {
      return ev && ev.detail && Object.keys(ev.detail).length > 0;
    },
    formatDetail(ev) {
      return JSON.stringify(ev.detail, null, 2);
    },
  };
}

Alpine.data('deliverability', component);
