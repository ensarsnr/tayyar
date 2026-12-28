# Webhooks and commit statuses

When something happens in a repository, Tayyar can send a signed HTTP request to an address you choose: a chat tool, an external CI, a deployment tool. In the other direction, an external system can report on a commit ("tests passed") with a token that allows nothing else. Design: [ADR-087](../decisions/ARCHITECTURE_DECISION_RECORDS.md#adr-087).

## 1. Turning it on (administrator)

Webhooks are off until an administrator decides where they may go: **Administration → Webhook targets**.

- **Allow public addresses (HTTPS only)**: repositories may send to addresses on the internet.
- **Internal targets**: systems on the internal network, one entry each:
  - a host name (`ci.corp.example`);
  - a suffix (`*.corp.example`, which matches the names below it but not `corp.example` itself);
  - an address or subnet (`10.1.2.3`, `10.1.0.0/16`).
  - Tick "Allow plain HTTP" only for a target that has no HTTPS.

Some addresses are refused whatever is set here:
- the server itself (loopback);
- link-local addresses, which include the cloud metadata addresses;
- `0.0.0.0/8`, multicast and broadcast;
- the subnets of the API container's own networks.

Every address a name resolves to is checked when the request is made, so a name cannot point somewhere else later. Redirects are not followed.

In production the firewall is the second line: set `HOOKS_ALLOW` (the same internal networks) and `HOOKS_PUBLIC=yes` (if public addresses are allowed) in `/etc/tayyar/firewall.env`, then `systemctl restart tayyar-firewall` ([INSTALL §3](../operations/INSTALL.md#3-firewall)).

## 2. Adding a webhook (maintainer)

1. Go to **Repository → Settings → Webhooks → Add webhook**.
2. Enter the URL and pick the events. A new webhook gets `push` only.
3. On creation, Tayyar shows a **secret** once. Store it in the receiver; it signs every request.
4. A `ping` delivery goes out at once; it shows up under **Recent deliveries**.

A webhook's page shows the last deliveries with the request and the response, "Redeliver" (the same body, a new delivery id and signature), "Send test", "Regenerate secret" (the old one stops working at once) and "Delete". Only maintainers and owners see webhooks. In an archived repository, webhooks cannot be changed and no events are sent.

## 3. The request

`POST` to your URL, with a JSON body of at most 256 KB and these headers:

| Header | Value |
|---|---|
| `Content-Type` | `application/json` |
| `User-Agent` | `Tayyar-Hookshot/1` |
| `X-Tayyar-Event` | `push`, `pull_request`, `pull_request_review`, `issues`, `comment`, `release`, `status`, `ping` |
| `X-Tayyar-Delivery` | delivery id (UUID); a redelivery has a new one |
| `X-Tayyar-Hook` | webhook id |
| `X-Tayyar-Timestamp` | Unix seconds when this attempt was signed |
| `X-Tayyar-Signature-256` | `sha256=` + hex HMAC-SHA256 of `<timestamp>.<body>` with the secret |

Answer with any `2xx` within 10 seconds (connection within 5). Anything else is retried after 1 min, 5 min, 30 min, 2 h and 6 h. That makes 6 attempts in all; after the last one the delivery is marked failed.

A `3xx` is not followed; it counts as a failure. Deliveries can arrive out of order and, after a retry or a redelivery, more than once: use `X-Tayyar-Delivery` to drop duplicates.

### Verifying the signature

Use the raw body exactly as received, before any JSON parsing. Reject the request if:
- the timestamp is more than 5 minutes off, which also stops replays;
- the signature does not match.

Compare the signatures in constant time.

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

function verifyTayyar(secret, timestamp, signature, rawBody) {
  const t = Number(timestamp);
  if (!Number.isInteger(t) || Math.abs(Date.now() / 1000 - t) > 300) return false;
  const expected = Buffer.from(`sha256=${createHmac('sha256', secret).update(`${t}.`).update(rawBody).digest('hex')}`);
  const given = Buffer.from(String(signature));
  return given.length === expected.length && timingSafeEqual(given, expected);
}
```

```python
import hashlib, hmac, time

def verify_tayyar(secret: str, timestamp: str, signature: str, raw_body: bytes) -> bool:
    try:
        t = int(timestamp)
    except ValueError:
        return False
    if abs(time.time() - t) > 300:
        return False
    mac = hmac.new(secret.encode(), f"{t}.".encode() + raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(signature, f"sha256={mac}")
```

Runnable versions, including a shell check with `openssl`, are in [`webhook-verify/`](webhook-verify/). The e2e test runs all three against a real delivery.

## 4. Payloads

Every body is a JSON object with these fields:

| Field | |
|---|---|
| `schemaVersion` | `1`. New fields may be added; existing fields keep their meaning within a version |
| `event`, `action` | the event and what happened, e.g. `pull_request` / `merged` (`null` for `ping`) |
| `occurredAt` | when it happened (ISO 8601) |
| `repository` | `{ id, fullName, defaultBranch, url }` |
| `sender` | `{ id, username, displayName, url }`, or `null` for the platform itself (CI, stale approval dismissal) |
| `truncated` | present and `true` when long texts or the commit list were cut to fit 256 KB |

Payloads contain no e-mail addresses, tokens or secrets: commit authors are sent by name.

| Event | Actions | Fields |
|---|---|---|
| `push` | `created`, `updated`, `forced`, `deleted` | `ref` (`refs/heads/…` or `refs/tags/…`), `before`, `after`, `created`, `deleted`, `forced`, `headCommit`, `commits` (the first 20 between `before` and `after`; empty when a ref is created or deleted), `totalCommits`. Web edits, merges and tags made by releases are pushes too |
| `pull_request` | `opened`, `edited`, `closed`, `reopened`, `merged`, `synchronize`, `ready_for_review`, `converted_to_draft` | `pullRequest`: `{ id, number, title, body, state, draft, url, author, head: { ref, sha }, base: { ref, sha }, mergeCommitSha, mergedBy, mergedAt, closedAt, createdAt, updatedAt }` |
| `pull_request_review` | `submitted`, `dismissed` | `review`: `{ id, state, body, commitSha, author, submittedAt, dismissedAt, dismissReason }` and `pullRequest` |
| `issues` | `opened`, `edited`, `closed`, `reopened`, `labeled`, `unlabeled`, `assigned`, `unassigned` | `issue`: `{ id, number, title, body, state, closeReason, url, author, labels, assignees, closedAt, createdAt, updatedAt }`; also `label` or `assignee` for those actions |
| `comment` | `created`, `edited`, `deleted` | `comment`: `{ id, body, author, url, createdAt, editedAt, deletedAt }` (the body is empty once deleted), and `issue` or `pullRequest` |
| `release` | `published`, `edited`, `deleted` | `release`: `{ id, tagName, targetSha, name, body, prerelease, url, author, createdAt, publishedAt }`. Drafts send nothing until they are published |
| `status` | the state | `sha`, `context`, `state` (`pending`, `success`, `failure`, `error`), `description`, `targetUrl`, `commitUrl`, `createdAt`. Built-in CI and external statuses alike |
| `ping` | – | `hook: { id, events }`, `zen` |

An example `push`:

```json
{
  "schemaVersion": 1,
  "event": "push",
  "action": "updated",
  "occurredAt": "2026-12-28T10:42:00.000Z",
  "repository": { "id": "0193…", "fullName": "ayse/site", "defaultBranch": "main", "url": "https://git.example.com/ayse/site" },
  "sender": { "id": "0193…", "username": "ayse", "displayName": "Ayşe Yılmaz", "url": "https://git.example.com/ayse" },
  "ref": "refs/heads/main",
  "before": "3f2a…",
  "after": "9c1d…",
  "created": false,
  "deleted": false,
  "forced": false,
  "headCommit": { "id": "9c1d…", "message": "Fix the menu", "author": { "name": "Ayşe Yılmaz" }, "timestamp": "2026-12-28T13:41:55+03:00", "url": "https://git.example.com/ayse/site/commit/9c1d…" },
  "commits": [{ "id": "9c1d…", "message": "Fix the menu", "author": { "name": "Ayşe Yılmaz" }, "timestamp": "2026-12-28T13:41:55+03:00", "url": "https://git.example.com/ayse/site/commit/9c1d…" }],
  "totalCommits": 1
}
```

## 5. Writing commit statuses from an external system

```
POST /api/v1/repos/<namespace>/<repo>/statuses/<sha>
Authorization: Bearer tyrp_…
{ "state": "success", "context": "jenkins/build", "description": "All 412 tests passed", "targetUrl": "https://ci.example.com/job/42" }
```

- `state`: `pending`, `success`, `failure` or `error`.
- `context`: 1–100 characters, the check's name.
- `description`: at most 140 characters.
- `targetUrl`: optional; must start with `http(s)://`.
- The answer is `201` with the status.

Errors:

| Status | Message | When |
|---|---|---|
| `404` | `commit_not_found` | the commit is not in the repository |
| `409` | `status_context_reserved` | the context is `ci` or starts with `ci/`: those names belong to the built-in CI, so it cannot be faked |
| `409` | `too_many_status_contexts` | the commit already has 50 different contexts |

Older records of the same context beyond 100 are removed.

External statuses show up next to the built-in CI's on pull requests and in commit lists. They can be **required checks**: name the context in the branch protection rule, and merging waits until it is `success` on the head commit. Each status is also sent as a `status` webhook event.

**A token for a CI system:**
1. An administrator creates a user for it, e.g. `ci-bot`.
2. A maintainer adds that user to the repository as **Developer**.
3. Signed in as `ci-bot`, create a token under **Settings → Security** with only **Commit statuses only (`repository:status`)** as API access and no Git access.

That token can post statuses and nothing else. It cannot read the repository, push, or call any other API.
