// @vitest-environment jsdom
/**
 * Phase 11 §1 — the ⚠ error badge as an actionable, accessible retry control.
 *
 * Before Phase 11 the badge carried the whole user-facing failure message in a
 * `title` it could never show (the overlay tree is `pointer-events: none`, which
 * suppresses tooltips), and there was no way to act on a failure at all. These
 * assertions pin the affordance AND the contract that keeps it from breaking the
 * reader site: nothing but the badge itself becomes interactive.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeBrowser } from "@webext-core/fake-browser";

vi.mock("webextension-polyfill", () => ({ default: fakeBrowser }));

import { OverlayManager } from "../../src/content/overlay/OverlayManager";
import { DEFAULT_SETTINGS } from "../../src/shared/settings";
import { OVERLAY_HOST_ATTR } from "../../src/shared/constants";
import type { Candidate } from "../../src/content/scanner";

function makeCandidate(id: string): Candidate {
  const el = document.createElement("img");
  el.width = 800;
  el.height = 1200;
  document.body.appendChild(el); // ensure() bails on a disconnected element
  return { id, el, url: `https://x/${id}.jpg` };
}

function containerOf(id: string): HTMLElement | null {
  const host = document.querySelector(`[${OVERLAY_HOST_ATTR}="${id}"]`);
  return (host?.shadowRoot?.querySelector(".mangalens-container") as HTMLElement) ?? null;
}

const badgeOf = (id: string): HTMLElement | null =>
  (containerOf(id)?.querySelector(".mangalens-badge") as HTMLElement) ?? null;

describe("OverlayManager — ⚠ retry badge (Phase 11 §1)", () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it("with onRetry wired: the badge is a focusable button that names the failure", () => {
    const onRetry = vi.fn();
    const mgr = new OverlayManager({
      settings: DEFAULT_SETTINGS,
      hostname: "example.com",
      onRetry,
    });
    const cand = makeCandidate("a");
    mgr.setError(cand, "network");

    const badge = badgeOf("a");
    expect(badge).not.toBeNull();
    expect(badge!.getAttribute("role")).toBe("button");
    expect(badge!.getAttribute("tabindex")).toBe("0");
    // The accessible name must carry the failure, not the bare "⚠" glyph, AND
    // advertise the affordance.
    const label = badge!.getAttribute("aria-label")!;
    expect(label).toContain("network");
    expect(label).toContain("retry");
    expect(badge!.title).toBe(label); // tooltip and a11y name agree
    mgr.stop();
  });

  it("click invokes onRetry with the candidate, and does not reach the host page", () => {
    const onRetry = vi.fn();
    const hostClick = vi.fn();
    document.addEventListener("click", hostClick);
    const mgr = new OverlayManager({
      settings: DEFAULT_SETTINGS,
      hostname: "example.com",
      onRetry,
    });
    const cand = makeCandidate("a");
    mgr.setError(cand, "malformed");

    badgeOf("a")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(onRetry).toHaveBeenCalledWith(cand);
    // §7.2: the reader's page-forward-on-click must not also fire.
    expect(hostClick).not.toHaveBeenCalled();

    document.removeEventListener("click", hostClick);
    mgr.stop();
  });

  it("Enter and Space activate it; other keys do not", () => {
    const onRetry = vi.fn();
    const mgr = new OverlayManager({
      settings: DEFAULT_SETTINGS,
      hostname: "example.com",
      onRetry,
    });
    mgr.setError(makeCandidate("a"), "refusal");
    const badge = badgeOf("a")!;

    badge.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    badge.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
    expect(onRetry).toHaveBeenCalledTimes(2);
    badge.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    badge.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    expect(onRetry).toHaveBeenCalledTimes(2); // Tab must still move focus
    mgr.stop();
  });

  it("WITHOUT onRetry the badge stays a passive indicator (no role, no tabindex)", () => {
    // The region-select surface constructs an OverlayManager with no onRetry: a
    // drag-select result has no tracked candidate to re-send, so offering a retry
    // affordance there would be a dead control.
    const mgr = new OverlayManager({
      settings: DEFAULT_SETTINGS,
      hostname: "example.com",
    });
    mgr.setError(makeCandidate("a"), "network");

    const badge = badgeOf("a")!;
    expect(badge.getAttribute("role")).toBeNull();
    expect(badge.getAttribute("tabindex")).toBeNull();
    expect(badge.title).not.toContain("retry"); // plain message, no affordance copy
    mgr.stop();
  });

  it("a throwing onRetry never escapes into the host page (rule 6)", () => {
    const mgr = new OverlayManager({
      settings: DEFAULT_SETTINGS,
      hostname: "example.com",
      onRetry: () => {
        throw new Error("boom");
      },
    });
    mgr.setError(makeCandidate("a"), "unknown");

    expect(() =>
      badgeOf("a")!.dispatchEvent(new MouseEvent("click", { bubbles: true })),
    ).not.toThrow();
    mgr.stop();
  });

  it("`aborted` still renders nothing (silent) even with onRetry wired", () => {
    const mgr = new OverlayManager({
      settings: DEFAULT_SETTINGS,
      hostname: "example.com",
      onRetry: vi.fn(),
    });
    mgr.setError(makeCandidate("a"), "aborted");
    expect(containerOf("a")).toBeNull(); // host dropped entirely
    mgr.stop();
  });

  it("re-sending clears the badge: setPending rebuilds the container", () => {
    // Why no explicit badge teardown exists in retry(): the re-send's setPending
    // runs clearContent, which takes the badge (and its listeners) with it.
    const mgr = new OverlayManager({
      settings: DEFAULT_SETTINGS,
      hostname: "example.com",
      onRetry: vi.fn(),
    });
    const cand = makeCandidate("a");
    mgr.setError(cand, "network");
    expect(badgeOf("a")).not.toBeNull();

    mgr.setPending(cand);
    expect(badgeOf("a")).toBeNull();
    expect(containerOf("a")!.querySelector(".mangalens-skeleton")).not.toBeNull();
    mgr.stop();
  });
});
