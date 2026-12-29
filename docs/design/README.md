# iglo.email design

Kickoff design for porting listmonk v7 to Bun + SQLite and adding lifecycle sequences. Read in order.

| # | Doc | Covers |
|---|---|---|
| 1 | [Scope](01-scope.md) | Goals, non-goals, what is kept, deferred or dropped from listmonk |
| 2 | [Architecture](02-architecture.md) | Runtime, process model, background loops, module layout, configuration, distribution |
| 3 | [Data model](03-data-model.md) | listmonk's Postgres schema mapped to SQLite, new tables, migrations |
| 4 | [Sending](04-sending.md) | SMTP, campaigns, transactional API, unsubscribe, tracking, bounces, send log, webhooks |
| 5 | [Sequences](05-sequences.md) | Events API, sequence definitions, conditions, scheduler, marketing rules |
| 6 | [Templates](06-templates.md) | Template language for user-authored email and the admin UI views |
| 7 | [API and admin UI](07-api-and-ui.md) | API compatibility policy, authentication, admin UI port, public pages |
| 8 | [Port plan](08-port-plan.md) | Upstream baseline, milestones, testing strategy |
| 9 | [Decisions](09-decisions.md) | Short decision records with reasons |
| 10 | [Open questions](10-open-questions.md) | What still needs the owner |
| 11 | [Work plan](11-work-plan.md) | Tasks, briefs, council review and merge, run by agents |
| 12 | [Completeness audit](12-completeness-audit.md) | Audit against typical newsletter, lifecycle and transactional needs (D89) |
| 14 | [Projects](14-projects.md) | Implemented (D142): several projects in one instance, one configuration, one admin, a global send queue with SES quota planning, project-scoped API and MCP |
| 15 | [External sources](15-external-sources.md) | Planned (D169, B150): sequences read user activity from a project's PocketBase instead of pushed events |
| 16 | [Inbox](16-inbox.md) | Phase 1 built (D208, D209, D211, B192): per-project mailboxes, SES inbound, 1:1 sending, a React app with Web Push on the instance host, one-off IMAP import (API/MCP/CLI) |
| 17 | [Inbox access by local domain](17-inbox-domains.md) | Proposal for an instance-owned inbox, project access by verified local domains and an offline migration |

## Decisions at a glance

- Independent rewrite derived from listmonk **v7.0.0-beta.1** (`6fcd95f`), not an upstream-tracking fork.
- **AGPL-3.0**, inherited from listmonk.
- **Bun ≥ 1.4, TypeScript, one compiled executable.** Linux x86-64 and arm64 only, plus a multi-arch Docker image that wraps the executable (D89).
- **SQLite only** (`bun:sqlite`, WAL), one process: an instance with `instance.db` and one database per project, routed by hostname ([D142](09-decisions.md#d142-one-instance-serves-several-projects-owner-2026-11-23)).
- **Durable work is rows in SQLite** processed by in-process loops. No Postgres, Redis, BullMQ or workflow engine.
- **listmonk's HTTP API is the starting point, not a constraint** ([D143](09-decisions.md#d143-listmonks-api-is-a-starting-point-not-a-constraint-owner-2026-11-23)): ported endpoints begin with listmonk's design and change whenever a feature, a simpler design or a better API needs it. Each change is listed as a deliberate difference. New features get new endpoints.
- **Admin UI:** v7's server-rendered views ported to server-side TSX; v7's Alpine.js, Oat, CodeMirror and Squire assets reused.
- **User-authored templates use Liquid** (LiquidJS) instead of Go templates.
- **Sequences are data:** definitions plus enrollments with a due time. Conditions are a small JSON predicate language.
- **Marketing sends are at-most-once:** a crash can skip an email, never duplicate it.

## Status

All MVP tasks in the [work plan](11-work-plan.md) are merged. [`docs/status.md`](../status.md) holds the current state and backlog.
