# Phase 11 — Recoverable failures

**Goal:** every failure the user can see, they can also understand and retry —
without a reload, and without waiting out a 10-minute negative-cache TTL.

## Why this phase

The project reached Phase 10 with 901 green tests and a failure surface that
could not be acted on at all:

1. **The ⚠ badge's message was unreachable.** `OverlayManager.setError` put the
   entire user-facing message in `badge.title`, but `.mangalens-badge` was
   `pointer-events: none` inside a `pointer-events: none` container — a tooltip
   never fires on such an element. Only `auth`/`rate-limit` also toasted, so for
   `network`, `malformed`, `refusal` and `unknown` — four of the six visible
   kinds — the user's *entire* signal was an unexplained red glyph.
2. **Nothing retried `network`/5xx.** `callWithRetry` retried only `rate-limit`,
   and `PriorityQueue` runs at `maxRetries: 0` by design. A one-second blip on
   page 7 of 40 left a permanent failure.
3. **No user-initiated retry existed anywhere**, and `malformed`/`refusal` are
   negative-cached for `NEGATIVE_TTL_MS` (10 min) — so even a full reload
   replayed the cached failure.

`docs/PROMPTS.md:213` had specified a badge retry action since Phase 7; it was
never built.

## Scope delivered

### §1 — The badge becomes a control (`OverlayManager.ts`, `styles.css`)

- `.mangalens-badge` opts into `pointer-events: auto` + `cursor: pointer`, with a
  `:focus-visible` ring. **Scoped to the badge alone**, which exists only in the
  `error` state — container, skeleton, spinner, fills and labels all stay
  `pointer-events: none`, so §7.2's "the reader site keeps working" contract holds
  everywhere else. Precedent: `.mangalens-toast` already does exactly this. The
  click handler also `stopPropagation()`s, so even those 400 square pixels never
  reach the host page's page-forward handler.
- New optional `OverlayManagerOptions.onRetry`. When wired, the badge gets
  `role="button"`, `tabindex="0"`, an `aria-label` carrying the failure **and**
  the affordance (a screen reader previously got a bare "⚠"), a click handler, and
  an Enter/Space keydown mirror (`role="button"` alone is not operable). The
  handler is try/caught — rule 6, a listener on the reader's document must never
  throw into it.
- **Without** `onRetry` the badge stays exactly as it was: no role, no tabindex,
  no affordance copy. This is what the region-select surface gets — a drag-select
  result has no tracked candidate to re-send, so a retry control there would be
  dead.
- New locale key `errorRetryHint` ("click to retry").

### §2 — `ViewportQueue.retry(candidate)` (`viewportQueue.ts`, `content/index.ts`)

Wired as `onRetry: (candidate) => viewportQueue?.retry(candidate)` — the same
late-bound closure idiom as the existing `onImageGone: () => scanner?.scan()`,
since the overlay is constructed before the queue.

`retry()` dispatches straight to `sendTranslate(candidate, 0, timeout, true)`,
mirroring how `requestAll` calls it directly. **It deliberately does not enter
`planEnqueues`/tier logic**: that machinery exists to bound *automatic* spend, and
the user has just named this page. Routing a gesture through it would let the
anchored reading window silently swallow the click on any page outside the current
horizon. For the same reason it neither arms nor disarms `translateAllIntent`.

**The wedge (the non-obvious part).** After a provider error, `sendTranslate`
leaves the record at `requested: true` — only the timeout/abort/not-cached
branches reset it — and `sendTranslate` early-returns on that flag. Without an
explicit reset the click is a **silent no-op**. `retry()` therefore re-checks
candidate identity against `tracked`, then clears `requested`, `requestId` and
`suppressed` before re-sending. The identity re-check is also what stops a stale
badge from resurrecting a candidate that scrolled away or whose element MangaDex
has since recycled to a different page.

Priority 0, so the retry outranks every prefetch/translate-all job already queued.
Pause needs no special handling: `sendTranslate`'s pause gate returns before any
state flip, leaving the candidate unrequested for resume's reobserve to pick up.

### §3 — `forceRefresh` (`messages.ts`, `translateHandlers.ts`)

New optional `TranslatePageRequest.forceRefresh` (optional ⇒ every pre-11 caller
is byte-compatible, same idiom as `cancelTranslation`'s `mode?`). Threaded
`retry()` → `sendTranslate` → the `translatePage` handler → `translateImage`.

At the cache branch it makes a live **negative** entry fall through to the miss
path. Three deliberate asymmetries:

- **A positive hit is never bypassed.** Re-running a success would re-spend the
  user's money for a byte-identical result. The retry's job is unsticking
  failures, not invalidating successes — a user who wants a *different*
  translation changes a setting, which re-keys the cache.
- **`cacheOnly` wins over `forceRefresh`.** A probe must never call the provider,
  and a probe that merely skipped its negative would fall to the `cacheOnly`
  throw and report `not-cached` — a lie about a page we *do* hold a result for.
- A repeat failure simply re-negative-caches, refreshing the TTL. That is the
  honest new verdict.

A normal send omits the field entirely, so the on-wire message shape is unchanged
for every non-retry path.

### §4 — Transient retry in the provider layer (`ProviderBase.ts`)

`callWithRetry` now also retries `kind === "network"`, capped at
`NETWORK_RETRY_ATTEMPTS = 2` rungs of the existing `backoffMs` ladder.

- **No separate 5xx handling was needed**: `mapHttpError` already folds every
  `status >= 500` into `network`, and 529 already joins the rate-limit branch.
- **Separate counters per kind.** Sharing one `attempt` would let a couple of 429s
  silently consume the network budget (or vice versa). Both are bounded, so an
  alternating sequence still terminates.
- **Shorter than the rate-limit ladder on purpose.** A 429 tells us *when* the
  provider will be ready; a transport fault promises nothing, and every attempt
  re-uploads the whole image against the caller's `requestAllTimeoutMs` budget.
- `auth`, `refusal`, `malformed`, `unknown` are still never retried — repeating
  them re-spends on the same verdict. `aborted` is unaffected (the `isAbortError`
  check in `callOnce` maps it before the network arm can see it), and
  `this.sleep(waitMs, signal)` still rejects promptly on abort.

**Accepted risk, flagged:** a fetch can throw *after* the provider received and
billed the request (response lost in transit), so a network retry can rarely
double-bill one page. Bounded at 2 attempts and vastly outweighed by unsticking
the common transient case.

### §5 — `network` joins the toast set (`toast.ts`)

Its cause is usually *outside* the page (the connection, not this image), so a
per-image badge under-reports it: a chapter that loses the network showed a
scatter of red glyphs with no shared explanation. `malformed`/`refusal` stay
badge-only — they are genuine per-image verdicts, and §1's click now gives each
one an individual retry. The plumbing already existed (`onProviderError` fires for
every non-aborted kind), so this is one set entry plus its tests.

## Deliberate calls

- **The bad-key path was already handled and is untouched.** `gate.ts`'s
  `translationSignature` deliberately includes `apiKey`, so entering a correct key
  classifies as `re-request` — a full teardown/re-activate that clears every badge
  and re-requests errored pages automatically. The plan's original "fix key → click
  ⚠" scenario was designed against a path that already works; §1's click targets
  **same-settings** failures instead.
- **`NEGATIVE_TTL_MS` was left at 10 minutes.** The badge-click bypass removes the
  sharp edge it caused; shortening it would weaken the "a stuck page does not
  hammer the provider" guarantee for the automatic path that still honors it.
- **No "retry all failed" popup button.** Out of scope; the per-page control is the
  primitive, and a bulk action needs its own spend-confirmation design.

## Version bumps

**None.** `PROMPT_VERSION` (3), `CACHE_VERSION` (2), `SNAP_VERSION` (4) and
`SETTINGS_SCHEMA_VERSION` (1) are all untouched — `forceRefresh` is an additive
optional message field, not a record-shape change. **This phase costs zero
re-spend on cached pages.**

## Tests: 932 unit (+31 net over the 901 baseline; 1 existing test re-pointed)

- **`viewportRetry.test.ts` (new, 10)** — kept separate rather than bolted onto the
  two existing viewport suites, which already overlap. Covers, in the handoff's
  hazard order: intent neither armed nor disarmed (both directions, observed via
  whether a later registration auto-sends); the `requested` wedge reset; priority 0
  + `forceRefresh` on the wire; a normal send omitting `forceRefresh`; the anchored
  window bypassed; no-ops for an unregistered candidate, a recycled element id, and
  post-`stop()`; and the pause round-trip leaving nothing wedged.
- **`overlayRetryBadge.test.ts` (new, 7)** — role/tabindex/aria-label; click fires
  `onRetry` and does **not** reach the host page; Enter and Space activate while
  other keys (incl. Tab) do not; no `onRetry` ⇒ passive badge; a throwing handler
  never escapes; `aborted` still silent; `setPending` clears the badge.
- **`translateHandlersForceRefresh.test.ts` (new, 5)** — asserts at the seam
  boundary (`prepareImage` called or not) rather than on a downstream result, so it
  is independent of the browser APIs the miss path needs: negative replays without
  the flag, falls through with it, a positive hit is never bypassed, `cacheOnly`
  beats `forceRefresh`, and a plain miss is unaffected.
- **`providerBase.test.ts` (+7)** — fetch-throw retried and recovered; 5xx retried;
  the 2-attempt cap (shorter than the rate-limit ladder); deterministic kinds never
  retried; abort never retried; separate rate-limit/network budgets; abort during a
  network backoff rejects promptly.
- **`toast.test.ts` (1 re-pointed, +2)** — the pre-existing "never toasts the
  non-actionable kinds" test asserted `network → skip`, which Phase 11 inverts; it
  was mechanically re-pointed to the remaining badge-only kinds (the same treatment
  Phase 10 gave four 9.9 tests), and two tests were added for the new behavior.

`npm run check` green (typecheck + ESLint + 932 tests). `npm run build` clean
(background 59.47 kB). `npm run lint:ext` **0/0/0**.

## `npm run test:e2e`: BLOCKED — pre-existing environment fault, not this phase

All 5 scenarios fail at WebDriver **session construction** with
`InvalidArgumentError: Argument --remote-allow-system-access can't be set via
capabilities`, before any extension code loads.

**Verified pre-existing**: the entire Phase 11 diff was stashed, `dist/` rebuilt
from the clean baseline, and the suite re-run — all 5 fail identically with zero
Phase 11 code present. The cause is the toolchain: geckodriver 0.37.1 (built
2026-07-17) no longer accepts that flag as a browser argument via capabilities.
The harness added it at `smoke.spec.mjs:238` for Firefox 153+ Marionette on the
assumption it was "inert on older versions"; it is now actively rejected.

**This needs its own fix** (pass the flag as a geckodriver-level argument, or gate
it on the driver version) and is filed as follow-up work rather than folded into
Phase 11 — it is a harness change, not a product change, and doing it here would
mix an unrelated toolchain repair into a behavior diff.

## Manual verification (live key + MangaDex): NOT run

The live pass is the other half of this phase and is still outstanding. Expected:

1. Wrong key → auth toast + "Open settings"; correcting it should clear badges and
   re-translate **automatically** via the gate's `re-request` (no click) — verify
   this long-standing path actually works live.
2. Typo'd model → a generic `unknown` badge. Record how bad it reads; it motivates
   the model-aware Test button in the next phase.
3. Kill the network mid-chapter briefly → automatic recovery, no badge.
4. Kill it long enough to exhaust the 2-attempt ladder → badge + exactly one
   network toast; restore the network and click ⚠ → the page translates.
5. A refused page → badge; click ⚠ → a real provider call (not the 10-minute
   negative replay).
6. Hover any ⚠ → the message is now actually visible. Tab to it → focus ring;
   Enter retries.
7. Confirm a click on the badge does **not** page-forward the reader.

Record measured cost/page against `getCostStats()` **and** the Anthropic console —
that delta is the ground truth the next phase's model-keyed pricing calibrates
against.
