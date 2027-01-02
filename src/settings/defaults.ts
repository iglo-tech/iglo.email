// Defaults adapted from listmonk schema.sql at 6fcd95f.
import type { PreferenceField } from "@/public/preference-fields";
import { sourceDefaults } from "@/sources/settings";
import { defaultFilterBrands } from "@/inbox/brands";
import { defaultVolumeAddress, defaultVolumeDomain } from "@/inbox/volume";

export const defaults = {
  "app.site_name": "Mailing list",
  // Native (B126, D123): the operator's own site. Empty is none. Validated as a root URL is (D107).
  "app.site_url": "",
  "app.favicon_url": "",
  // A placeholder for a new install (B129 review, N1): it names no product, and an existing install
  // keeps its stored sender.
  "app.from_email": ["Newsletter <noreply@example.com>"],
  "app.logo_url": "",
  "app.max_send_errors": 1000,
  "app.cache_slow_queries": false,
  "app.cache_slow_queries_interval": "0 3 * * *",
  "app.enable_public_archive": true,
  "app.enable_public_subscription_page": true,
  "app.show_optin_page": true,
  "app.enable_public_archive_rss_content": true,
  "app.send_optin_confirmation": true,
  "app.check_updates": false,
  "app.notify_emails": [],
  "app.lang": "en",
  "privacy.individual_tracking": false,
  "privacy.disable_tracking": false,
  "privacy.unsubscribe_header": true,
  "privacy.allow_blocklist": true,
  "privacy.allow_export": true,
  "privacy.allow_wipe": true,
  "privacy.allow_preferences": true,
  // Native (B147, D160): the subscriber attributes the manage view shows and lets subscribers edit, each
  // with a label, a type and its rules. Empty shows none. See `preferenceFieldShape` in validate.ts.
  "privacy.preference_fields": [] as Array<PreferenceField>,
  "privacy.exportable": ["profile", "subscriptions", "campaign_views", "link_clicks"],
  "privacy.domain_blocklist": [],
  "privacy.domain_allowlist": [],
  "privacy.record_optin_ip": false,
  // Native: minimum ISO 8601 interval between marketing sends to one subscriber.
  "marketing.min_interval": "P7D",
  // Native: account-wide maximum send rate (messages/s, 0 = no cap).
  "messaging.max_send_rate": 14,
  // Native (B139, D154): the SES account's API access, an instance key. Validated, the secret masked,
  // stored; no sender reads them yet (B145, B142). Empty is none.
  "inbox.enabled": false,
  "inbox.owner_senders": [],
  "inbox.ses_topic_arns": [],
  "inbox.s3_bucket": "",
  "inbox.s3_prefix": "inbound/",
  "inbox.s3_keep_days": 0,
  "inbox.s3_region": "",
  "inbox.s3_access_key": "",
  "inbox.s3_secret_key": "",
  // Native (#401): the antispam filter engine's per-rule modes (`off`, `shadow`, `enforce`), keyed by
  // rule id (src/inbox/filter.ts). Empty is every rule in shadow; a rule it does not name is shadow too.
  "inbox.filter.rules": {} as Record<string, string>,
  // Native (#406): the brands the impersonation rule watches, each with the domains it legitimately
  // sends from (src/inbox/brands.ts). A copy the settings store can hand out, never the seed itself.
  "inbox.filter.brands": defaultFilterBrands.map((brand) => ({
    name: brand.name,
    domains: [...brand.domains],
  })),
  // Native (#412): the volume rules' 24-hour limits, counted messages per sender address and per
  // sender domain in one mailbox (src/inbox/volume.ts). Zero disables that rule in any mode.
  "inbox.filter.volume_address_24h": defaultVolumeAddress,
  "inbox.filter.volume_domain_24h": defaultVolumeDomain,
  "ses.api_region": "",
  "ses.api_access_key_id": "",
  "ses.api_secret_access_key": "",
  // Native (B191, D207): the SES message log. The estimated cost of 1,000 messages in dollars; the
  // bounce and complaint rates (percent of messages sent, over the trailing 7 days) at which a
  // project queues `reputation.warning`; how many hours without an SES event make ingestion stale;
  // and how many days messages and their events are kept.
  "ses.cost_per_1000": 0.1,
  "ses.warning_bounce_rate": 4,
  "ses.warning_complaint_rate": 0.08,
  "ses.events_stale_hours": 24,
  "ses.events_retention_days": 90,
  // Native: refuse webhook targets outside public unicast, checked after DNS resolution. On by
  // default (D122). Migration 24 turns a stored false on once, and an operator's later false is kept.
  "webhooks.block_private_addresses": true,
  // Native (B150a, D169 amended, D170): host names whose source URL may resolve to a private,
  // loopback, link-local or unique-local address while the block above is on. Webhooks never use it.
  "sources.private_hosts": [] as Array<string>,
  // Native (B162a, D188): the external sources module. Off on a new instance; the upgrade turns it on
  // when a project already names a source URL. While off no source loop runs and the source keys,
  // routes and MCP tools are absent; nothing stored is lost.
  "sources.enabled": false,
  // Native (B186, D206): address validation (src/validation). Off on a new and an upgraded instance:
  // on, the disposable lists are fetched every hour, a new subscriber's mail domain is looked up in
  // DNS, and earlier hard bounces and complaints in any project refuse an address. The operator's
  // block and allow rules apply whether it is on or off.
  "validation.enabled": false,
  // Disposable-domain lists: JSON arrays of domains, or text with one domain a line (`#` comments).
  "validation.disposable_lists": [
    "https://deviceandbrowserinfo.com/api/emails/disposable",
    "https://raw.githubusercontent.com/Igloczek/burner-email-providers/master/emails.txt",
    "https://raw.githubusercontent.com/wesbos/burner-email-providers/master/emails.txt",
    "https://raw.githubusercontent.com/7c/fakefilter/main/txt/data.txt",
    "https://raw.githubusercontent.com/unkn0w/disposable-email-domain-list/main/domains.txt",
    "https://raw.githubusercontent.com/disposable/disposable-email-domains/master/domains_strict.txt",
    "https://raw.githubusercontent.com/disposable-email-domains/disposable-email-domains/master/disposable_email_blocklist.conf",
  ] as Array<string>,
  // Mail providers trusted without the disposable and DNS checks.
  "validation.known_providers": [
    "gmail.com",
    "googlemail.com",
    "yahoo.com",
    "yahoo.co.uk",
    "hotmail.com",
    "hotmail.co.uk",
    "outlook.com",
    "icloud.com",
    "me.com",
    "mac.com",
    "live.com",
    "msn.com",
    "proton.me",
    "protonmail.com",
    "hey.com",
    "fastmail.com",
    "aol.com",
  ] as Array<string>,
  // DNS servers for the mail-domain check: IP addresses, each with an optional port.
  "validation.dns_servers": ["1.1.1.1", "8.8.8.8"] as Array<string>,
  // Native (B150a, D170, D188): the project's external source (15-external-sources section 2). No
  // connector or an empty URL is no source; the password is masked as the SES secret is.
  ...sourceDefaults,
  "security.captcha": {
    altcha: {
      enabled: false,
      complexity: 300_000,
    },
    hcaptcha: {
      enabled: false,
      key: "",
      secret: "",
    },
  },
  "security.oidc": {
    enabled: false,
    provider_url: "",
    provider_name: "",
    client_id: "",
    client_secret: "",
    auto_create_users: false,
    logout: false,
    default_user_role_id: null,
    default_list_role_id: null,
    roles: [],
  },
  "security.trusted_urls": [],
  "security.trusted_proxies": [],
  "security.public_rate_limit": { subscribe: 30, optin: 60, unsubscribe: 300, privacy: 10 },
  "security.session_duration": "7d",
  "upload.provider": "filesystem",
  "upload.extensions": ["jpg", "jpeg", "png", "gif", "svg", "*"],
  "upload.filesystem.upload_path": "uploads",
  "upload.filesystem.upload_uri": "/uploads",
  "upload.s3.url": "https://ap-south-1.s3.amazonaws.com",
  "upload.s3.public_url": "",
  "upload.s3.aws_access_key_id": "",
  "upload.s3.aws_secret_access_key": "",
  "upload.s3.aws_default_region": "ap-south-1",
  "upload.s3.bucket": "",
  "upload.s3.bucket_domain": "",
  "upload.s3.bucket_path": "/",
  "upload.s3.bucket_type": "public",
  "upload.s3.expiry": "167h",
  // Native (B51): seeded items carry fixed uuids, so a stored default keeps its password on its first
  // save. A new item without a uuid never takes a stored one's secret (validate.ts preserve).
  smtp: [
    {
      uuid: "c2c9f916-4ef3-4ef8-af8f-cad47d772a76",
      enabled: true,
      exclude_from_default: false,
      host: "smtp.yoursite.com",
      port: 25,
      auth_protocol: "cram",
      username: "username",
      password: "password",
      hello_hostname: "",
      max_conns: 10,
      idle_timeout: "15s",
      wait_timeout: "5s",
      max_msg_retries: 2,
      msg_retry_delay: "10ms",
      tls_type: "STARTTLS",
      tls_skip_verify: false,
      email_headers: [],
      from_addresses: [],
    },
    {
      uuid: "134e4236-5b7c-4b5a-a7c7-9a433a7d0063",
      enabled: false,
      exclude_from_default: false,
      host: "smtp.gmail.com",
      port: 465,
      auth_protocol: "login",
      username: "username@gmail.com",
      password: "password",
      hello_hostname: "",
      max_conns: 10,
      idle_timeout: "15s",
      wait_timeout: "5s",
      max_msg_retries: 2,
      msg_retry_delay: "10ms",
      tls_type: "TLS",
      tls_skip_verify: false,
      email_headers: [],
      from_addresses: [],
    },
  ],
  messengers: [],
  "bounce.enabled": false,
  "bounce.webhooks_enabled": false,
  "bounce.actions": {
    soft: {
      count: 2,
      action: "none",
    },
    hard: {
      count: 1,
      action: "blocklist",
    },
    complaint: {
      count: 1,
      action: "blocklist",
    },
  },
  "bounce.ses_enabled": false,
  // Native (D75): the SNS topics whose messages the SES route accepts; empty accepts none.
  "bounce.ses_topic_arns": [],
  "bounce.azure": {
    enabled: false,
    shared_secret: "",
    shared_secret_header: "",
  },
  "bounce.sendgrid_enabled": false,
  "bounce.sendgrid_key": "",
  "bounce.postmark": {
    enabled: false,
    username: "",
    password: "",
  },
  "bounce.forwardemail": {
    enabled: false,
    key: "",
  },
  "bounce.lettermint": {
    enabled: false,
    key: "",
  },
  "bounce.mailboxes": [
    {
      uuid: "8d918b63-9838-46d2-a924-dcb0c64ddd3b",
      enabled: false,
      type: "pop",
      host: "pop.yoursite.com",
      port: 995,
      auth_protocol: "userpass",
      username: "username",
      password: "password",
      return_path: "bounce@example.com",
      scan_interval: "15m",
      tls_enabled: true,
      tls_skip_verify: false,
    },
  ],
  // Native (B129, D127): the operator's brand. An empty accent is the built-in blue; the font is a
  // system stack or a validated Google Fonts family; `auto` is the logo when one is set, else the name.
  "appearance.brand.accent": "",
  "appearance.brand.font": "system-sans",
  "appearance.brand.header": "auto",
  "appearance.admin.custom_css": "",
  "appearance.admin.custom_js": "",
  "appearance.public.custom_css": "",
  "appearance.public.custom_js": "",
  "maintenance.db": {
    vacuum: false,
    vacuum_cron_interval: "0 2 * * *",
  },
} as const;
