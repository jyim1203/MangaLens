/**
 * Global constants shared across background, content, popup, and options.
 * Keep this file dependency-free (imported everywhere, including tests) —
 * type-only imports from ./types are fine, they're erased at compile time.
 */
import type { DetectorModelId, ProviderId } from "./types";

/** Extension display name, used in logs and UI. */
export const EXTENSION_NAME = "MangaLens";

/**
 * The model each provider runs when the user hasn't picked one
 * (`settings.model` empty). SINGLE SOURCE OF TRUTH: every adapter's
 * `defaultModel`, the cache-key model resolver (`resolveEffectiveModel`), and
 * the popup/options model-input placeholders all read from here, so the stored
 * `PageTranslation.model`, the value actually sent to the provider, the cache
 * key, and what the UI shows can never disagree (Phase 4.1 item 3 / Phase 6).
 * `custom` has no default — an OpenAI-compatible endpoint may name its model
 * however it likes. Moved here from providers/ProviderBase.ts in Phase 6
 * (ProviderBase re-exports it) because the UI pages need it and importing the
 * provider engine into the popup bundle would drag the whole prompt layer in.
 */
export const DEFAULT_MODELS: Record<ProviderId, string> = {
  gemini: "gemini-2.0-flash",
  anthropic: "claude-haiku-4-5",
  openai: "gpt-4o-mini",
  openrouter: "google/gemini-2.0-flash-001",
  custom: "",
};

/**
 * Bumped whenever prompt text in providers/prompt.ts changes in a way that
 * affects output. Part of the translation cache key so stale translations
 * are never served after a prompt change. (Gap resolution #4 — see docs.)
 *
 * v3 (Phase 9.5 §1): the bbox rule now boxes speech/thought bubbles as the WHOLE
 * balloon (not the tight text strip) — the paid root fix for "text floats out of
 * the bubble". Every cached `p2` page re-translates once on next view (accepted).
 */
export const PROMPT_VERSION = 3;

/**
 * Bumped whenever the {@link import("./types").PageTranslation} shape stored in
 * the IndexedDB cache (F13) changes structurally. It names the object store's
 * database (`background/cache.ts`), so an increment starts a fresh store and old
 * records are never read back with a mismatched schema. WHY separate from
 * {@link PROMPT_VERSION}: prompt changes invalidate individual entries (they are
 * folded into each cache KEY), whereas a value-shape change must retire the whole
 * database at once.
 *
 * v2 (Phase 4.1 item 6): added the `meta` object store holding a running
 * `totalBytes`, so eviction no longer deserializes the whole store on every
 * write. Old `mangalens-cache-v1` databases are swept on first open (item 8).
 */
export const CACHE_VERSION = 2;

/** Human-readable provider names for the popup/options dropdowns (Phase 6). */
export const PROVIDER_LABELS: Record<ProviderId, string> = {
  gemini: "Google Gemini",
  anthropic: "Anthropic",
  openai: "OpenAI",
  openrouter: "OpenRouter",
  custom: "Custom endpoint",
};

/**
 * Bumped whenever the Phase 12A crop-sheet translation prompt/schema in
 * providers/prompt.ts changes. Separate from {@link PROMPT_VERSION} so hybrid
 * prompt tweaks never invalidate single-shot `"vlm"` cache entries.
 */
export const CROP_PROMPT_VERSION = 2;

/** Default local Python/ONNX detector server URL (Phase 12A). */
export const DEFAULT_DETECTOR_ENDPOINT = "http://127.0.0.1:8765";

/** Human-readable labels for local detector model ids (Options UI). */
export const DETECTOR_MODEL_LABELS: Record<DetectorModelId, string> = {
  "yolo-bubble": "YOLO Bubble (fast, speech/thought bubbles)",
  "comic-text-detector": "Comic Text Detector (bubbles + captions/SFX)",
};

/** Keyboard command id from manifest.json — keep in sync with src/manifest.ts. */
export const CMD_TOGGLE = "toggle-mangalens";

/** Drag-select command id (F10, Phase 7) — keep in sync with src/manifest.ts. */
export const CMD_SELECT_REGION = "select-region";

/** Peek-original toggle command id (F14, Phase 7) — keep in sync with src/manifest.ts. */
export const CMD_PEEK_ORIGINAL = "peek-original";

/**
 * The attribute the {@link import("../content/overlay/OverlayManager").OverlayManager}
 * stamps on every overlay HOST element. Lives here (dependency-free) so the
 * scanner can recognise our own hosts and skip the `style` mutations the overlay
 * writes on every scroll/resize sync — otherwise scrolling would drive an endless
 * self-triggered re-scan (Phase 5.1 item 4). Host children live in a shadow root,
 * so only the host itself is ever visible to the page-level MutationObserver.
 */
export const OVERLAY_HOST_ATTR = "data-mangalens-overlay";
