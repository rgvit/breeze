# Blackpoint Cyber provider (read-only pilot)

This provider uses the existing Breeze EDR connection, mapping, guarded HTTP,
rate-limited polling, persistence, and scoped read services. It does not add an
installer, webhook, isolation, remediation, or other vendor write operation.

## API contract observed in a read-only pilot

* Fixed host `https://api.blackpointcyber.com`; credential via `Authorization: Bearer`.
* `GET /v1/tenants/` uses `data` plus `meta.currentPage`, `totalItems`, `pageSize`, `totalPages`.
* `GET /v1/assets/?class=DEVICE` uses the same envelope and `x-tenant-id` header.
* `GET /v1/alert-groups?skip=0&take=50&status=OPEN` and `status=RESOLVED`
  return `items`, `total`, `skip`, and `take`. Both buckets are read in full on
  each detection poll; no unverified vendor delta cursor or date filter is used.
* `class=SOURCE` identified agent, external-scan, and network-scan sources.
  The legacy `/v1/detections/` returned HTTP 404 and is not used.

All DTOs and tests in this directory are synthetic. The provider bounds the
number of pages; malformed, incomplete, duplicate or cross-tenant listings fail
the sync rather than return a misleading partial inventory. A group missing from
a response is never marked resolved. The provisional poll intervals and rate
budget are conservative and must be tuned after vendor rate-limit validation.

## Staging acceptance gates (before production or upstream submission)

1. Use one read-only connection per partner. Confirm the tenant `accountId`
   is a single stable partner identity, including after credential rotation.
   Explicitly map only a selected test organization. Verify tenant scopes on
   real assets and both alert-group/nested-alert `customerId` fields; mismatches
   must fail closed. Do not place any actual keys or customer rows in test fixtures.
2. Verify successful requests through Breeze's existing guarded fetch transport.
   The cURL pilot succeeded; a Python HTTP client returned 403. Do not bypass
   TLS validation, host allowlists, SSRF protections, or vendor security controls.
3. Confirm the vendor's full alert status vocabulary and risk-score severity
   semantics. Until then status coverage is partial and severity is `unknown`;
   original numeric risk score is retained in stored metadata. Explicit RESOLVED
   does not establish successful remediation. `updated` is not a resolution time.
4. Confirm agent evidence and compare linked and unmatched assets against the
   Blackpoint console. Discovery-only assets must not inflate protection coverage.
   Agent heartbeat does not imply health, online state or live Defender protection;
   those normalized health fields remain unknown without a verified vendor state.
5. Alert groups intentionally remain tenant-scoped for the pilot. Before adding
   automatic device attribution, verify that the nested alert's `deviceId`
   matches the vendor asset ID and that group membership and sticky attribution
   cannot expose sibling devices across site scopes.
6. Verify the bounded AI posture projection (explicit booleans, canonical times,
   missing/stale observations unknown) and site/device scoping with shadow mode.
   Full Defender Manager policies, exclusions, signature state, and real-time
   protection are not established by the asset boolean.

Do not infer a clean environment from partial coverage or missing telemetry.
