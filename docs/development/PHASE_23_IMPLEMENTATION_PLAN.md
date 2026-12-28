# Phase 23: Webhooks and External Commit Statuses Implementation Plan

> **Status:** Approved (2026-12-28: "onaylıyorum"), implemented; test report [PHASE_23_TEST_REPORT](PHASE_23_TEST_REPORT.md), waiting for the product owner's review · **Date:** 2026-12-25 · **Approval:** recommended order after the public release (webhooks after the release process); plan approved 2026-12-28; settings layout "list + detail page" chosen 2026-12-28

Source: GitHub issue #7, [ADR-087](../decisions/ARCHITECTURE_DECISION_RECORDS.md#adr-087) (revises the deferred [ADR-059](../decisions/ARCHITECTURE_DECISION_RECORDS.md#adr-059)).

When something happens in a repository (a push, a pull request, an issue, a comment, a release, a commit status), Tayyar sends a signed HTTP request to the addresses the maintainers configured. In the other direction, an external system (CI, deployment tool) can write a status to a commit with a token that allows nothing else. An administrator first decides which targets are allowed; until then the feature is off.

## 1. Decisions

| # | Decision | ADR-087 |
|---|---|---|
| 1 | Repository-level webhooks; selected events; signed JSON; delivery log, retries, redelivery, test. No project/system level, no GitHub/Slack formats, no redirects | §1 |
| 2 | `webhook.manage` = MAINTAINER; ADMIN/AUDITOR read; archived repository: read-only and no events; 20 per repository | §2 |
| 3 | Off by default. Admin "Webhook targets": "allow public addresses" switch (https only) and an internal list (host, `*.suffix`, IP/CIDR, plain HTTP option). Loopback, link-local/metadata, `0.0.0.0/8`, multicast and the API's own subnets always refused. Connected IP checked at connect time; no redirects; TLS always verified | §3 |
| 4 | Production: `api` on a separate `egress-hooks` network plus a firewall rule in INSTALL | §4 |
| 5 | Events: `push` (branches and tags), `pull_request`, `pull_request_review`, `issues`, `comment`, `release`, `status`, `ping`; new webhooks get `push` only | §5 |
| 6 | `WebhookEmitter.emit(tx, …)` next to the notification calls, in the same transaction; no event bus; no matching webhook = no rows | §6 |
| 7 | Own versioned payload schema in `@tayyar/shared`; body rendered by the sender (not in the transaction), stored, ≤ 256 KB | §7 |
| 8 | `X-Tayyar-Signature-256` = HMAC-SHA256 over `timestamp.body`; verification examples tested | §8 |
| 9 | Platform-generated secret shown once; AES-256-GCM with HKDF from `MFA_ENCRYPTION_KEY`, `key_id`; `mfa-rekey` covers it | §9 |
| 10 | Sender job every 5 s, 20 per run, 5 in parallel, `SKIP LOCKED` lease; 5 s/10 s timeouts; retries 1 m → 6 h, 6 attempts; 1 000 pending cap; 30-day retention | §10 |
| 11 | `POST …/statuses/:sha`; `commit_status.write` = DEVELOPER; PAT scope `repository:status`; `ci` and `ci/…` reserved; 50 contexts per commit, 100 records per context | §11 |
| 12 | Audit webhook changes and target settings with scheme and host only | §12 |
| 13 | Settings "Webhooks" and admin "Webhook targets"; layout shown as visual options first; TR and EN | §13 |

## 2. Database

Migration `phase23_webhooks`:

- `webhook_settings`: single row (`id = 1` CHECK), `allow_public bool default false`, `updated_by_id → users`, `updated_at`.
- `webhook_allowed_targets`: `id uuid`, `pattern` (host, `*.suffix` or CIDR; unique, normalized lower case), `kind` CHECK (`host | suffix | cidr`), `allow_http bool`, `note` (≤ 200), `created_by_id → users`, `created_at`.
- `webhooks`: `id uuid`, `repository_id → repositories` (CASCADE), `url` (≤ 2 048, `https?://` CHECK), `events text[]` (CHECK against the event list, non-empty), `active bool`, `secret_ciphertext bytea`, `secret_key_id`, `created_by_id → users` (SET NULL), `created_at`, `updated_at`; at most 20 per repository (service check under the repository row lock).
- `webhook_events`: `id uuid`, `repository_id` (CASCADE), `event`, `action`, `data jsonb` (what the sender needs to render), `body bytea` (rendered, null until first send), `actor_id → users` (SET NULL), `created_at`; index `(created_at)` for cleanup.
- `webhook_deliveries`: `id uuid`, `webhook_id → webhooks` (CASCADE), `event_id → webhook_events` (CASCADE), `status` CHECK (`PENDING | SENDING | SUCCEEDED | FAILED | SKIPPED`), `attempts`, `next_attempt_at`, `request_headers jsonb` (no secret; the signature header is stored, it reveals nothing), `response_status`, `response_headers jsonb` (selected), `response_body` (≤ 4 KB), `duration_ms`, `error_code`, `redelivery_of → webhook_deliveries` (SET NULL), `created_at`, `finished_at`; indexes `(status, next_attempt_at)` and `(webhook_id, created_at desc)`.
- `commit_statuses`: `created_by_id → users` (SET NULL, null for CI). The existing CHECKs stay.
- Permissions `webhook.manage` (MAINTAINER) and `commit_status.write` (DEVELOPER) in the matrix; PAT scope `repository:status` in the shared enum and in the `personal_access_tokens.scopes` CHECK if there is one.

## 3. Work items

| ID | Work | Test |
|---|---|---|
| P23-01 | ADR-087, this plan; SYSTEM_ARCHITECTURE (out-of-scope list, new `Webhooks` module, flows), DATABASE_DESIGN, SECURITY_ARCHITECTURE (T19 SSRF, §4.2, §5.4, §9, §10), roadmap, issue #7 | – |
| P23-02 | Shared: event and action list, payload schemas v1 (zod), webhook and target DTOs, the status write request, `repository:status` scope, reserved-context helper | unit: schemas, reserved contexts (`ci`, `ci/x`, `CI/x`, `cix` allowed) |
| P23-03 | Migration and Prisma models; permissions; audit actions | migration applies on a copy of the e2e database; permission matrix test |
| P23-04 | Target policy: address classification (public, private, always refused, IPv4-mapped IPv6), allowlist matching (host, suffix, CIDR), the API's own interface subnets from `os.networkInterfaces()` | unit: table tests for every range, `::ffff:127.0.0.1`, `0.0.0.0`, `169.254.169.254`, `fd00::1`, suffix edge cases (`evil-example.com` vs `*.example.com`) |
| P23-05 | Safe HTTP client: `http(s).request` with a `lookup` hook that resolves, checks every address and connects to the checked one; no redirects; timeouts; response read limit; TLS always verified | integration: local test servers; DNS rebinding (a resolver that answers public then `127.0.0.1`), a 302 to an internal address, slow response, huge response, HTTP when not allowed |
| P23-06 | Secret: generate, encrypt with `key_id`, decrypt with the previous key; `mfa-rekey` re-encrypts webhook secrets | unit; e2e of `mfa-rekey` extended |
| P23-07 | Webhook CRUD API (`v1/repos/:ns/:repo/hooks`): list, create (returns the secret once), update, delete, regenerate secret, test (ping); target check on save; archived repository refused; limit 20 | e2e: permissions (DEVELOPER 404/403, MAINTAINER ok, AUDITOR read), secret never in a GET, audit metadata without path and query |
| P23-08 | Admin API (`v1/admin/webhooks/targets`): settings switch and list | e2e: ADMIN only, audit, validation |
| P23-09 | `WebhookEmitter` and the hook points: push (post-receive, branch API, web edit, web merge, tags from releases and the tag API), pull requests, reviews (including stale dismissal), issues (including closed by a PR), comments, releases, statuses (CI and external) | e2e per event: one action → one event with the right `event`/`action`; no webhook → no rows; inactive webhook and archived repository → no rows; rollback of the business transaction → no rows |
| P23-10 | Payload rendering in the sender: DTO mapping, commit list for `push` (first 20 and total, through the Git engine), size cap, stored body | unit: renderer per event; e2e: push with 25 commits, force push, tag delete, no email addresses in any payload |
| P23-11 | Sender job: lease, parallel limit, signature headers, retry schedule, `FAILED` after 6 attempts, pending cap and `SKIPPED`, redelivery; cleanup after 30 days with its own advisory lock | e2e with a local receiver: signature verifies, retries on 500 and on refused target, two API instances do not send the same delivery twice |
| P23-12 | Status write API: `POST v1/repos/:ns/:repo/statuses/:sha`; permission and PAT scope (guard change: a route can accept `repository:status` for writes); commit existence check; reserved contexts; per-commit and per-context limits; `status` event | e2e: PAT with only `repository:status` can write a status and cannot do anything else (create issue, push, merge); `ci/x` → 409; unknown sha → 404; required check satisfied by an external status unblocks merge |
| P23-13 | Web: "Webhooks" settings section (list, form, events, one-time secret, deliveries, request/response, redeliver, test), admin "Webhook targets", status writer shown on the status list; TR and EN texts and error codes. Layout chosen from visual options before coding | component tests: form validation, secret shown once, delivery view; e2e browser smoke of the happy path |
| P23-14 | Docs: payload reference with examples, signature verification examples (Node, Python, shell) run by a test against a real delivery; INSTALL (`egress-hooks`, firewall rule, admin setting), RUNBOOK (failing deliveries), API reference for statuses and the CI token recipe | the verification examples are executed in the test suite |
| P23-15 | Compose: `egress-hooks` network on `api` in `docker-compose.prod.yml`; CI Nginx/compose checks still pass | `docker compose config`; staging smoke test |
| P23-16 | Test report, PROJECT_STATUS, security self-review of the SSRF guard and the token scope | full suite: lint, typecheck, unit, e2e, build, staging smoke |

## 4. Exit criteria

- V1: With the admin setting untouched, no webhook can be created.
- V2: Loopback, link-local (including `169.254.169.254`), `0.0.0.0/8` and the API's own subnets are refused whatever the admin list says. DNS rebinding and redirects to internal addresses are refused (tests in P23-05).
- V3: Every event in §5 produces exactly one delivery per subscribed active webhook. A rolled-back action produces none.
- V4: A receiver that is down or slow does not change the duration of a push or merge measurably (e2e timing against a receiver that sleeps 10 s).
- V5: The signature examples in the docs verify a real delivery in the test suite; a modified body or an old timestamp fails.
- V6: The secret appears once in the creation response and nowhere else: not in GETs, logs, audit metadata or delivery records.
- V7: A token with only `repository:status` can post a status and nothing else; `ci` and `ci/…` contexts cannot be written from outside.
- V8: External statuses show next to CI statuses and can be required checks.
- V9: Webhook changes and admin target changes are audited with scheme and host only.
- V10: Lint, typecheck, all unit and e2e suites, build and the staging smoke test pass; the test report lists the results.

## 5. Out of scope

- Project-level and system-level webhooks.
- Chat-specific formats (Slack, Teams, Discord message bodies). Planned as a follow-up issue: a "chat message" payload option once the generic delivery works.
- GitHub-compatible payloads, an event stream API, following redirects, outbound proxies.
- Automatic disabling of a webhook that keeps failing (it shows as failing; a maintainer decides).
- Writing statuses from the built-in CI through the new API (CI keeps writing directly).
