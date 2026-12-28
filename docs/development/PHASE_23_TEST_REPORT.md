# Phase 23 Test Report: Webhooks and external commit statuses

> **Date:** 2026-12-28 · **Scope:** P23-01 – P23-16 ([plan](PHASE_23_IMPLEMENTATION_PLAN.md), [ADR-087](../decisions/ARCHITECTURE_DECISION_RECORDS.md#adr-087), tayyar issue #7) · **Status:** waiting for the product owner's review

## 1. Summary

When something happens in a repository, Tayyar sends a signed HTTP request to the addresses its maintainers configured. An external system can write a status to a commit with a token that can do nothing else. Everything is off until an administrator allows targets.

- **Target policy (SSRF):**
  - Administration → Webhook targets has two parts: a switch for public HTTPS addresses, and a list of internal targets (host, `*.suffix`, IP/CIDR, optionally plain HTTP).
  - Always refused, whatever the settings say:
    - loopback, link-local (cloud metadata included), unspecified, multicast, broadcast;
    - IPv4-mapped forms of all of these;
    - NAT64/6to4/Teredo, which are treated as private;
    - the subnets of the API's own interfaces.
  - Every resolved address is checked at connection time, by our own `lookup` on `http.request`.
  - A name with one bad address among good ones is refused as a whole.
  - No redirects, no proxy, no connection reuse. TLS is always verified.
- **Events:**
  - Covered: `push` (branches and tags: post-receive, branch API, web edit, web merge, tags from releases and the tag API), `pull_request`, `pull_request_review`, `issues`, `comment`, `release`, `status` (built-in CI and external), `ping`.
  - They are written in the business transaction, next to the notification calls.
  - No webhook subscribed means one indexed query and no rows.
  - Archived repositories and inactive webhooks get nothing.
- **Delivery:**
  - A sender job inside the API runs every 5 s, takes 20 deliveries per pass and sends 5 at once.
  - Rows are leased with `FOR UPDATE SKIP LOCKED`.
  - The body is rendered once (commits for `push` through the Git engine), stored, and reused by retries and redeliveries.
  - Each request is signed with HMAC-SHA256 over `timestamp.body`.
  - Retries come after 1 min, 5 min, 30 min, 2 h and 6 h, then the delivery is `FAILED`.
  - Over 1 000 pending deliveries, new ones are written as `SKIPPED`.
  - Events are kept for 30 days unless one of their deliveries is still pending.
- **Secret:**
  - 32 random bytes, shown once on creation and regeneration.
  - Stored with AES-256-GCM under an HKDF key of its own, bound to the webhook id, with a key id.
  - `mfa-rekey` re-encrypts webhook secrets as well.
- **External statuses:**
  - `POST /api/v1/repos/:ns/:repo/statuses/:sha`, with the permission `commit_status.write` (DEVELOPER).
  - New PAT scope `repository:status`: such a token can write statuses and nothing else.
  - `ci` and `ci/…` are reserved for the built-in CI.
  - Limits: 50 contexts per commit, 100 records per context.
  - External statuses can be required checks.
- **Interface:**
  - The layout is the one the product owner chose ("list + detail page").
  - Repository → Settings → Webhooks lists the webhooks. The new page shows the secret once.
  - The detail page has settings, test, secret regeneration, delete, and the delivery log with request and response and redelivery.
  - Administration → Webhook targets.
  - The token form offers "Commit statuses only".
  - Texts in Turkish and English.
- **Operations:**
  - Firewall settings `HOOKS_ALLOW` and `HOOKS_PUBLIC` on the API's existing egress bridge (ADR-087 note b: a second egress network would have taken the SMTP route).
  - INSTALL §13, RUNBOOK §7a.
  - Integration guide `docs/integrations/WEBHOOKS.md`, with verification examples in Node, Python and shell.

## 2. Exit criteria

| # | Criterion | Evidence |
|---|---|---|
| V1 | With the admin setting untouched, no webhook can be created | e2e `webhooks_disabled` (409) before any target; again after the last target was removed. Web: the admin page warns "Webhooks are off". Smoke test: refused in the UI until a target was added |
| V2 | Loopback, link-local, `0.0.0.0/8` and the own subnets are refused whatever the list says; DNS rebinding and redirects are refused | Unit (`target-policy`, 74 tests): every range, IPv4-mapped spellings, suffix look-alikes, own subnets, entries cannot open always-refused addresses. Unit (`safe-http`): a resolver that answers public and then loopback is refused at connect time with no request reaching the server; a name with a metadata address among public ones refused; literal internal addresses refused before connecting; user info refused; TLS with an unverifiable certificate refused; 302 not followed. e2e: 301 to `169.254.169.254` recorded as `redirect_not_followed`, no second request; save-time refusals `address_always_refused`, `address_not_allowed`, `http_not_allowed`, `webhook_url_unresolvable`. Firewall script run in a Linux container: the expected rules, a malformed `HOOKS_ALLOW` refused |
| V3 | Every event produces one delivery per subscribed active webhook; a rolled-back action none | e2e: web commit → one `push` with its commit; issue opened, commented, closed → exactly `issues.opened`, `comment.created`, `issues.closed`; unsubscribed `pull_request_review` → no event; pull request opened → `synchronize` on a new commit → `merged`, with one `push` for the merge; release → `release.published` and a tag `push` (`created`); a status → `status`; rolled-back transaction → no row; inactive webhook → no row |
| V4 | A receiver that is down or slow does not slow a push or merge | By construction: the only work in the user's transaction is the insert (§6); sending runs in its own job outside any transaction. Unit (`safe-http`): a receiver that never answers ends the attempt at the time limit; a 1 MiB response is cut at the read limit |
| V5 | The documented examples verify a real delivery; a changed body or an old timestamp fails | e2e runs `verify.mjs`, `verify.py` and `verify.sh` against the received `ping`: accepted; changed body, a timestamp an hour old and another secret refused. The same check inline on every delivery the suite receives. A Python 3.10-only syntax in the first draft was caught this way and fixed |
| V6 | The secret is shown once and nowhere else | e2e: not in the list or detail responses, not in delivery records, not as plaintext in the ciphertext column, not in the audit log. Web: shown once on the new page and after regeneration, gone after "Copied, hide it". Unit: does not decrypt for another webhook id or an unknown key id. `mfa-rekey` e2e: moved to the current key, no value in the audit log |
| V7 | A token with only `repository:status` posts a status and nothing else; `ci`/`ci/…` cannot be written from outside | e2e: `201` with the writer stored; reading the repository and creating an issue `403 insufficient_scope`; `ci`, `ci/build`, `CI/test` → `409 status_context_reserved`; unknown commit `404`; a REPORTER with the scope `403`. Unit: `repository:status` satisfies no other scope and none satisfies it |
| V8 | External statuses show next to CI and can be required checks | e2e: listed by the existing read endpoint; a protection rule requiring `jenkins/test` blocks the merge (`missingChecks: ['jenkins/test']`) until the status is written, then the merge succeeds |
| V9 | Webhook and target changes are audited with scheme and host only | e2e: created, updated, secret regenerated, deleted, redelivered; `admin.webhook_targets.updated` for added and removed; the URL's path and query (with a token in them) never in the metadata |
| V10 | Lint, typecheck, all suites, build, staging smoke test | §3 |

## 3. Test runs

All on the development machine (macOS, Node 24), 2026-12-28, the HTTPS staging stack rebuilt from this branch.

| Check | Result |
|---|---|
| `pnpm lint` (oxlint, forbidden APIs) | 0 errors; no new warnings |
| `pnpm typecheck` | 0 errors |
| API unit | 865 passed (was 750; +115: target policy 74, guarded HTTP client 11, secrets 3, payload 3, RBAC matrix, admin route coverage, scopes) |
| Shared | 434 passed (+5) |
| Web (jsdom) | 575 passed (+12: settings list, new and detail pages, admin page, menu) |
| Runner, git-ssh, scripts | 75 passed (unchanged) |
| API e2e, `webhooks.e2e-spec.ts` alone | 17/17, several times |
| API e2e, full suite | 806 tests (804 run, 2 skipped as before). Six full runs, each finding fixed before the next (§4): the last two runs clean (804/804); one run between them had 6 failures, all in the serial e-mail files (below) |
| `pnpm build` | passes; the new routes `settings/hooks/new` and `settings/hooks/[id]` are built |
| Staging | the images rebuilt from this branch; the migration `20261228130000_phase23_webhooks` applied; API healthy; `WebhooksModule` and the routes registered |
| Browser smoke test on HTTPS staging | **58/58**, exit 0, **0 CSP violations**. The new step: refused while the administrator allowed nothing (the expected 409 is the only one), a target added, the webhook created with its secret shown once, the ping tried by the real sender every 5 s and its failure shown with a reason (staging has no way out), no token from the URL on screen, deleted, target removed |
| Firewall script | run in a throwaway Linux container with `NET_ADMIN`: the expected `tayyar-smtp` rules for `HOOKS_ALLOW` and `HOOKS_PUBLIC=yes`; a malformed `HOOKS_ALLOW` refused before any rule changed |

**The serial e-mail failures, not explained.** One full run had 6 failures, all in the three `*.serial.e2e-spec.ts` files that send e-mail: the mail a test queued and sent had not reached the test SMTP server when it was looked for. An earlier run had one similar failure ("a comment notifies by e-mail"), and one `500` when opening a pull request in `notification-email.serial`.
- These files run after every other file, one at a time. They send only their own rows (others' rows are pushed an hour ahead first). This phase changes nothing in the e-mail path.
- With the server's error log captured in that file, the next two full runs passed completely, so the `500` was not caught.
- A full run of clean `main` on the same machine, for comparison, passed (786/786), once.
- So it cannot be said yet whether this is the machine's load (the staging stack and builds were running alongside) or something this branch makes more likely. **To watch in CI**, where the e2e job runs on a quiet machine.
- **GitHub CI (Linux), PR #24:**
  - The first run passed every file but one: the serial e-mail files were clean. The one failure was the webhook test's own assumption that `10.1.2.3` is on no local network; CI runners sit in `10.x`, so the server correctly answered `address_own_network`. The test now picks a private address outside the machine's networks.
  - The second run was all green and merged. The e-mail failures did not appear on a quiet machine.

## 4. Known limitations and findings

- **Who wrote an external status is not shown on the pull request yet.** It is stored (`commit_statuses.created_by_id`) and in the `status` payload (ADR-087 note e).
- **No chat-specific payloads** (Slack, Teams, Discord). Out of scope; a follow-up can add a "chat message" format.
- **Deliveries in one pass go out in parallel**, so their order is not guaranteed. This is documented; receivers deduplicate by `X-Tayyar-Delivery`.
- **Found while testing:** every e2e app with `SCHEDULER_ENABLED=true` (the developer `.env`) ran a webhook sender and took other files' deliveries. Test apps now get a quiet sender unless a file asks for one. The e-mail sender only escaped this because it needs SMTP.
- **Found while designing the network:** a separate `egress-hooks` bridge would have changed the API container's default route and taken the SMTP traffic with it. Webhooks use the existing egress bridge with extra firewall rules (ADR-087 note b).
- **Pre-existing flaky test, fixed here:** `web-edit.e2e-spec.ts` "P9: path attacks…" sends a 1.1 MB body to check the request limit. The server answers `413` before reading the body, and a client still writing sometimes gets `write ECONNRESET` instead. Seen on macOS under load (twice in two full runs, once in three runs alone), never in the Linux CI runs, and unrelated to this phase (the request never reaches the code changed here). The test now accepts the reset as the same refusal; the head is still checked not to move.
