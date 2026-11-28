// Logical-paragraph segmentation — the "translation unit" model.
//
// A container's direct children are split into *units*: maximal runs of inline
// content (text nodes + inline elements) delimited by block-level children,
// runs of >= SEGMENT_BR_SPLIT_MIN consecutive <br>s, and the container edges.
// Each unit is the minimal translation unit; block-level children are handed
// back to the marking scan so nested paragraphs (<li>, <p>, …) become units of
// their own.
//
// A run with no direct text of its own can still become a unit, but only when
// *every* element in it is mergeable (`isMergeableInline`: an all-inline subtree
// whose every leaf is a non-blank text node) or an empty shell (`isEmptyShell`:
// scaffolding that renders no content of its own). That is what makes
// `<div><span>Hello </span><span>world</span></div>` one sentence-sized unit
// instead of one translation per span, while keeping runs that are really page
// structure — a nested block, an `<img>`, an inline-block chip — out of the
// merge; those are descended into and become containers of their own. The old
// "container must own >= 1 valid direct text node" gate (isParagraphElement) is
// gone. See `flushRun` for the four ordered criteria, including the
// lone-inline-wrapper unwrap that keeps containers tight and translation-cache
// keys byte-compatible.
//
// Units are *derived data* — recomputed from the live DOM on every call,
// never stored. "Already translated" is likewise derived from the presence of
// our own `.duo-translation` marker inside the run. This keeps the marking
// pipeline zero-DOM-write and immune to page mutations invalidating stored
// node lists.
import {
    blockTagSet,
    BLOCK_SELECTOR,
    EXCLUDE_CHILD_ELEMENT_TAGS,
    SEGMENT_BR_SPLIT_MIN,
} from "@/main/constants";
import { contentValid } from "@/utils/dom";
import { isEditable, isExcludedNodeType, isTranslateIndicator } from "@/main/dom/predicates";
import { hasTranslatableText } from "@/main/dom/textNodes";
import { pageShadowRootOf } from "@/main/dom/shadowRoots";

/**
 * A host whose shadow tree renders *structure* — block-level content with real
 * text in it — as opposed to a piece of a sentence.
 *
 * The two failure directions are not symmetric, which is what sets the gate:
 *
 *   - calling an inline component a boundary CUTS A SENTENCE IN HALF
 *     (`Click <x-icon>★</x-icon> to continue.` → two units, two requests, and a
 *     translation injected inside the icon). Icon/badge/chip components are
 *     everywhere, so this would be constant, visible damage;
 *   - missing a boundary leaves that component's text untranslated. Narrower,
 *     and quiet.
 *
 * So "carries text" is NOT enough — `★` is text. The signal is that the root
 * renders a BLOCK: a card/article component emits `<p>`/`<div>`/`<li>`, an icon
 * emits a `<span>` or an `<svg>`. Note this check is only load-bearing for hosts
 * that are inline boxes themselves; a component declaring `:host{display:block}`
 * (the common shape for content components) is already a boundary via
 * `isBlockBoundary`, since `:host` rules do reach the host's computed style.
 *
 * Accepted gap: an INLINE host whose root holds only inline prose stays part of
 * the sentence, so that prose is never translated. Preferred over the alternative
 * of shredding every sentence containing an icon.
 */
function isTranslatableShadowHost(el: HTMLElement): boolean {
    const root = pageShadowRootOf(el);
    if (!root) return false;
    let rendersBlock = false;
    for (const child of Array.from(root.children)) {
        if (isSegmentBoundary(child as HTMLElement)) {
            rendersBlock = true;
            break;
        }
    }
    // Cheap structural test first; the subtree walk only runs on the few hosts
    // that actually look like structure.
    return rendersBlock && hasTranslatableText(root);
}

/**
 * Exclusive boundary anchors of a translation unit among its container's direct
 * children (null = container edge). Anchors sit *outside* the unit and are never
 * moved by the unit's own rewrite, so they survive translate/restore round-trips
 * and the insertion of our own nodes — which makes (container, range) the only
 * stable identity a unit has. See main/dom/unitHit.ts for the helpers.
 */
export interface UnitRange {
    start: ChildNode | null;
    end: ChildNode | null;
}

/**
 * What a translation unit hangs off. A `ShadowRoot` is a first-class container,
 * not a special case: it has `childNodes`, `insertBefore`/`appendChild` and
 * `querySelectorAll`, so every write-back and restore path works on it
 * unchanged. What it lacks is the *Element* surface (`matches`, `classList`,
 * `getBoundingClientRect`, IntersectionObserver eligibility) — each of those is
 * guarded at its one call site rather than by excluding roots from the model.
 */
export type UnitContainer = HTMLElement | ShadowRoot;

export interface TranslationUnit {
    container: UnitContainer;
    /** Ordered direct children of `container` making up this unit. */
    nodes: ChildNode[];
    /** True ⇒ `nodes` is exactly `container.childNodes` (legacy whole-element path). */
    wholeElement: boolean;
    /** Derived: a `.duo-translation` marker already sits inside this run. */
    translated: boolean;
}

export interface SegmentScan {
    units: TranslationUnit[];
    /** Block-ish children the marking scan should keep descending into. */
    descendChildren: HTMLElement[];
}

// Computed `display` values that make an element a segment boundary.
const BLOCK_DISPLAYS = new Set([
    "block", "flex", "grid", "list-item", "flow-root",
]);

const boundaryCache = new WeakMap<Element, boolean>();
const displayCache = new WeakMap<Element, string>();

/**
 * Computed `display` of a connected element, or undefined when unavailable.
 *
 * Memoized, and NOT redundantly with the two derived caches below: they store
 * their own booleans, so they never spare the underlying `getComputedStyle`.
 * The marking scan asks both questions of the same element in one pass —
 * `classify` → `isSegmentBoundary` → `isBlockBoundary`, then `flushRun` →
 * `isMergeableInline` → `isInlineBox` — so without this the element pays for
 * style resolution twice per scan.
 *
 * Only a real answer is cached. A detached element has no computed style at
 * all, and remembering that absence would freeze the tag-set fallback in place
 * for an element the page is about to insert. Same staleness trade-off as the
 * derived caches otherwise: `display` rarely changes at runtime, and a stale
 * hit only degrades to static-tag precision.
 */
function computedDisplay(el: HTMLElement): string | undefined {
    if (!el.isConnected) return undefined;
    const cached = displayCache.get(el);
    if (cached !== undefined) return cached;
    let display: string | undefined;
    try {
        display = getComputedStyle(el).display || undefined;
    } catch {
        return undefined;
    }
    if (display !== undefined) displayCache.set(el, display);
    return display;
}

/**
 * A `<script>` that a widget has turned into a rendering container: it holds
 * element children and CSS made it render (`display: contents` in practice).
 *
 * OpenWeb (Spot.IM) comments do exactly this — the loader mounts the whole
 * widget, shadow hosts included, inside its own `<script data-spotim-module>`
 * tag. Treating the tag as just another excluded element hides everything the
 * user reads there: the marking scan never visits the subtree, so the shadow
 * roots under it are never even discovered.
 *
 * The script's own text is still never translated — only its element children
 * are descended into, each as a container of its own. Both conditions are
 * needed: an ordinary script has no element children (the parser keeps its
 * content as text), and one that is not rendered (`display: none`, the UA
 * default) holds nothing the reader can see. Detached → no computed style →
 * false, the conservative answer.
 *
 * Reads `display` live, NOT through `computedDisplay`'s cache. The rule that
 * makes the script render arrives with the widget, i.e. after the first scan —
 * which has already classified the then-empty, `display:none` script while
 * segmenting its parent. A cached "none" would hide the widget for the life of
 * the page (measured on timesofisrael.com: exactly that). The cost is bounded by
 * the guard above: only scripts holding elements ever get this far.
 */
export function isRenderedScript(el: Element): boolean {
    if (el.tagName !== "SCRIPT" || !el.firstElementChild || !el.isConnected) return false;
    let display: string;
    try {
        display = getComputedStyle(el).display;
    } catch {
        return false;
    }
    return display !== "" && display !== "none";
}

/**
 * Whether `el` behaves as a block-level box. Computed style wins when
 * available (CSS can blockify a <span> or inline a <div>); detached elements
 * and environments without computed style fall back to the static tag set.
 * Results are cached — `display` rarely changes at runtime, and a stale hit
 * only degrades to static-tag precision.
 *
 * `display: contents` is the one value with no answer of its own: the element
 * generates NO box, its children are laid out as if they were the parent's. So
 * it answers for what actually renders — a boundary iff any child is one,
 * recursing through chained transparent wrappers (strictly descending, and each
 * level memoized). Answering a flat "inline" instead would swallow block
 * children into an inline run; `isSegmentBoundary`'s tag probe covers the common
 * shape (`<div>`/`<p>` children) but not CSS-blockified ones, and any direct
 * caller would get the wrong answer outright.
 */
export function isBlockBoundary(el: HTMLElement): boolean {
    const cached = boundaryCache.get(el);
    if (cached !== undefined) return cached;

    let result: boolean | undefined;
    const display = computedDisplay(el);
    if (display === "contents") {
        // What renders in place of this element is NOT necessarily `el.children`:
        //   - a shadow host renders its ROOT's children (its light children only
        //     render where a <slot> places them), so a `display:contents` host
        //     wrapping a block shadow tree would otherwise answer "inline";
        //   - a <slot> is `display:contents` by default and renders its ASSIGNED
        //     nodes, not the fallback content in `el.children`.
        // Projection order is deliberately not modelled — the only question is
        // whether any of them is a block.
        const root = pageShadowRootOf(el);
        let kids: Element[] = root
            ? [...Array.from(root.children), ...Array.from(el.children)]
            : Array.from(el.children);
        if (el.tagName === "SLOT") {
            const assigned = (el as HTMLSlotElement)
                .assignedNodes?.({ flatten: true })
                ?.filter((n): n is Element => n.nodeType === Node.ELEMENT_NODE) ?? [];
            if (assigned.length > 0) kids = assigned;
        }
        result = false;
        for (const child of kids) {
            if (isBlockBoundary(child as HTMLElement)) {
                result = true;
                break;
            }
        }
    } else if (display !== undefined) {
        result = BLOCK_DISPLAYS.has(display) || display.startsWith("table");
    }
    if (result === undefined) {
        result = blockTagSet.has(el.tagName.toLowerCase());
    }
    boundaryCache.set(el, result);
    return result;
}

// Inline-*level* boxes laid out as one unbreakable rectangle. An explicit list,
// NOT `!isInlineBox(el)`: `display: contents` generates no box of its own (what
// its children render as is the question `isBlockBoundary` already answers) and
// `display: none` is a collapsed region. Calling either one atomic would cut
// sentences in half.
const ATOMIC_INLINE_DISPLAYS = new Set([
    "inline-block", "inline-flex", "inline-grid", "inline-table",
]);

// The same verdict by tag, for the case computed style does not deliver one:
// a detached element. Just <button> — `<select>`/`<input>`/`<textarea>` are
// editable, so the marking scan skips them outright and `isEditable` below
// rejects them anyway; listing them would imply a behavior we do not have.
const ATOMIC_TAGS = new Set(["BUTTON"]);

// Controls by markup rather than by paint. An atomic box holding one is a widget
// even when every bit of its chrome sits on that control instead of on the box
// (Gemini's source chip: a bare `inline-flex` <div> around a styled <button>).
const WIDGET_SELECTOR = 'button,[role="button"]';

// The tag probe in `isSegmentBoundary`: anything that could make an inline
// wrapper a boundary — a block-tagged descendant, or a control that may be a
// labelled widget. Only a probe: the walker decides from computed style.
const BOUNDARY_PROBE = `${BLOCK_SELECTOR},${WIDGET_SELECTOR}`;

/** Whether `el`'s computed `display` makes it an atomic inline-level box. */
function isAtomicInlineBox(el: HTMLElement): boolean {
    const display = computedDisplay(el);
    return display !== undefined && ATOMIC_INLINE_DISPLAYS.has(display);
}

/**
 * Whether `el` paints a box of its own — padding, a border, a background or a
 * shadow. This is what separates a chip from a `<span class="nowrap">`: both are
 * `inline-block`, but only the chip is visibly a thing apart from the sentence.
 *
 * Cached like `display`, for the same reason: box chrome rarely changes at
 * runtime, a stale hit only misclassifies one element one way or the other, and
 * the read is a full `getComputedStyle` + several property reads. Only ever
 * asked of text-bearing atomic inline boxes, so the common path never pays it.
 * Detached elements have no computed style and answer `false` (not cached).
 */
const boxChromeCache = new WeakMap<Element, boolean>();

function hasBoxChrome(el: HTMLElement): boolean {
    if (!el.isConnected) return false;
    const cached = boxChromeCache.get(el);
    if (cached !== undefined) return cached;
    let cs: CSSStyleDeclaration;
    try {
        cs = getComputedStyle(el);
    } catch {
        return false;
    }
    const nonZero = (v: string) => parseFloat(v) > 0;
    // Border width is reported as `medium` when the style is `none` (jsdom) or
    // as `0px` (browsers); require a drawn style so neither counts.
    const border = (width: string, style: string) => style !== "none" && style !== "" && nonZero(width);
    const bg = cs.backgroundColor;
    const result =
        nonZero(cs.paddingTop) || nonZero(cs.paddingRight)
        || nonZero(cs.paddingBottom) || nonZero(cs.paddingLeft)
        || border(cs.borderTopWidth, cs.borderTopStyle)
        || border(cs.borderRightWidth, cs.borderRightStyle)
        || border(cs.borderBottomWidth, cs.borderBottomStyle)
        || border(cs.borderLeftWidth, cs.borderLeftStyle)
        || (bg !== "" && bg !== "transparent" && !/^rgba\(\s*\d+,\s*\d+,\s*\d+,\s*0\s*\)$/.test(bg))
        || (cs.backgroundImage !== "" && cs.backgroundImage !== "none")
        || (cs.boxShadow !== "" && cs.boxShadow !== "none");
    boxChromeCache.set(el, result);
    return result;
}

/**
 * Whether `el` is an atomic inline-level box carrying a label of its own — a
 * button, a chip, a badge.
 *
 * Such an element is inline-*level* but not inline *content*: it renders as one
 * unbreakable rectangle and its text belongs to it, not to the sentence around
 * it. Merged into the run it shares the paragraph's fate — never translated on
 * its own once the paragraph is translated, and (in DOUBLE) cloned into the
 * translation, which duplicates its id and leaves an inert copy on the page.
 *
 * All four conditions are load bearing; each keeps a different thing inside the
 * run, where cutting it out would split a sentence:
 *
 *   - **looks like a widget** — a `<button>`, `role="button"`, an element
 *     that paints its own box (`hasBoxChrome`), or one that holds a control
 *     (`WIDGET_SELECTOR`: the chrome is drawn on the control inside, as on
 *     Gemini's source chips). `display: inline-block` alone
 *     proves nothing: pages wrap product names and dates in
 *     `<span class="nowrap">` (inline-block + `white-space: nowrap`) purely to
 *     keep them on one line, and that text IS the sentence. Measured on
 *     testflight.apple.com: one `<p>` cut into eleven units by five such spans;
 *   - **carries text of its own** — a text-free `inline-block` icon
 *     (`<i class="icon"></i>`) is everywhere mid-sentence and has nothing to
 *     translate;
 *   - **not an excluded tag** — `<code>`/`<pre>` render as part of the line and
 *     their text is deliberately never translated;
 *   - **not editable** — an enabled `<input>`/`<textarea>` is the user's, not
 *     ours.
 *
 * Deliberately NOT memoized as a whole. The box halves are cached one level down
 * (`computedDisplay`, `hasBoxChrome`), and the text half must stay live: a
 * component that fills its label after first paint would be frozen as "not
 * atomic" forever. This is the same trap that keeps `isMergeableInline` uncached.
 */
// Ruby annotation elements (<ruby>, <rb>, <rt>, <rtc>, <rp>). In browsers their
// UA `display` values are `ruby`, `ruby-base`, `ruby-text`, `ruby-text-container`
// and `none` (not `inline`), and sites also restyle them with `inline-block` /
// `inline-flex` / `inline-table` or block-level `<rt>`. Semantically they are
// always inline phrasing annotations — never a chip boundary, never unwrapped
// as a standalone translation container, and always mergeable with surrounding
// inline runs.
const RUBY_INNER_TAGS = new Set(["RB", "RT", "RTC"]);
const RUBY_TAGS = new Set(["RUBY", "RB", "RT", "RTC", "RP"]);
const INLINE_DISPLAYS = new Set([
    "inline",
    "ruby",
    "ruby-base",
    "ruby-text",
    "ruby-base-container",
    "ruby-text-container",
]);

function isRubyInlineElement(el: HTMLElement): boolean {
    if (el.tagName === "RUBY") return !isBlockBoundary(el);
    return RUBY_INNER_TAGS.has(el.tagName);
}

function isRubyContainer(el: HTMLElement): boolean {
    return el.tagName === "RUBY" || computedDisplay(el) === "ruby";
}

export function isAtomicTextUnit(el: HTMLElement): boolean {
    if (RUBY_TAGS.has(el.tagName)) return false;
    const isButton = ATOMIC_TAGS.has(el.tagName);
    if (!isButton && !isAtomicInlineBox(el)) return false;
    if (isExcludedNodeType(el) || isEditable(el)) return false;
    // Nothing inside, nothing to carry — and nothing to walk. Icon components
    // drawn entirely from CSS (`<i class="icon"></i>`) are the bulk of a real
    // page's inline-block elements, and `hasTranslatableText` is not free for
    // them: it allocates a stack and spreads an empty childNodes list. Worth
    // ~3 ms of the ~15 ms this predicate costs on a synthetic page carrying
    // 3000 such icons — the rest is the per-element call itself, not the walk.
    if (!el.firstChild) return false;
    // Cached chrome read before the live text walk: on a real page most
    // text-bearing inline-blocks are nowrap/measurement wrappers, and this
    // rejects them without walking their subtree. The control probe is last:
    // native and early-exit, but not cached.
    if (
        !isButton
        && el.getAttribute("role") !== "button"
        && !hasBoxChrome(el)
        && !el.querySelector(WIDGET_SELECTOR)
    ) {
        return false;
    }
    return hasTranslatableText(el);
}

/**
 * Whether `el` must act as a segment boundary: it is a block box itself, an
 * atomic inline-level box with its own label, or an inline wrapper hiding block
 * content (`<span><div>…`) or a labelled widget (`<span><button>…`) that has to
 * be descended into instead of being swallowed into an inline run.
 *
 * The tag-level `querySelector` is only a *probe*. It runs natively with an
 * early exit, so it costs nothing on the overwhelming majority of inline
 * elements that hold no block-tagged descendant or control at all — but it must never be
 * the verdict on its own: a block-tagged descendant that CSS inlined
 * (`<div style="display:inline">`) renders as inline content, and calling its
 * wrapper a boundary cuts a sentence in half. A probe hit is therefore
 * re-checked against computed style with a TreeWalker rather than by
 * materializing every match — the walk stops at the first descendant that
 * really is a block, so (unlike a capped sample of `querySelectorAll`) a real
 * block sitting behind many inlined ones can't be missed.
 *
 * EXCLUDE_CHILD_ELEMENT_TAGS subtrees are rejected wholesale: script/style/
 * template/noscript content is not rendered and img/svg hold no HTML block
 * boxes, so nothing in them can break the line. This is deliberately NOT
 * `excludedTagSet` — `<pre>`/`<code>`/`<video>` do render, so a block inside
 * them is a real boundary even though their text is never translated.
 *
 * Atomic inline-level boxes (`inline-block` / `inline-flex` / …) are rejected
 * the same way: the box is laid out as ONE inline rectangle, so whatever blocks
 * sit inside it are contained there and cannot break the line the wrapper is
 * on. Without this, an inline math renderer's `<span><div style="display:
 * inline-block"><img style="position:absolute">` (Google Search, "written as
 * ∇f") makes the wrapper a boundary — the absolutely positioned `<img>` is
 * blockified to `display:block` and the walker takes it for a real block —
 * and the sentence is cut on both sides of the formula.
 *
 * Except when the atomic box is itself a labelled widget (`isAtomicTextUnit`),
 * asked BEFORE the reject: a widget is a boundary wherever it sits, the same
 * verdict `classify` gives it as a direct child, and a transparent inline
 * wrapper around one changes nothing about that. Rejecting it too is what broke
 * Gemini's cited paragraphs: `<sources-carousel-inline>` (inline) wraps the
 * source chip, an `inline-flex` <div> around a <button>. The wrapper stayed in
 * the run, and being neither mergeable nor an empty shell it vetoed the merge —
 * the sentence came out as one unit per citation span.
 *
 * Detached elements need no shortcut: without computed style the walker
 * already degrades to the tag-level verdict (`isBlockBoundary` falls back to
 * the block tag set, `isAtomicTextUnit` to `<button>`).
 *
 * Known gap, unchanged from before: the inverse case, a CSS-*blockified* inline
 * tag (`<span><span style="display:block">`), is invisible to the tag probe.
 * Catching it would mean walking every inline subtree unconditionally, which
 * isn't worth the cost.
 */
export function isSegmentBoundary(el: HTMLElement): boolean {
    if (isBlockBoundary(el)) return true;
    // Its content is widget structure, never part of the surrounding sentence —
    // and a run cannot carry it anyway: serialization skips SCRIPT subtrees. It
    // has to be handed to the scan to be descended into. (The common
    // `display:contents` + block-children shape already returned above.)
    if (isRenderedScript(el)) return true;
    // A component that renders structure of its own has to be descended into,
    // not merged into a neighbouring run — its content lives in a separate tree
    // that the run's serialization cannot reach. Placed after the WeakMap-cached
    // block test and gated on a single `el.shadowRoot` read, which is null for
    // essentially every element on a page.
    if (isTranslatableShadowHost(el)) return true;
    // Its label is not part of the surrounding sentence. Ordered after the two
    // above so the subtree walk inside it only runs for elements that are
    // already known to be atomic boxes.
    if (isAtomicTextUnit(el)) return true;
    if (!el.querySelector(BOUNDARY_PROBE)) return false;
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_ELEMENT, {
        acceptNode(node: Node): number {
            const child = node as HTMLElement;
            if (EXCLUDE_CHILD_ELEMENT_TAGS.has(child.tagName) && !isRenderedScript(child)) {
                return NodeFilter.FILTER_REJECT;
            }
            // A labelled widget is never sentence text, however deep the
            // inline wrapper holds it. Must precede the atomic-box reject.
            if (isAtomicTextUnit(child)) return NodeFilter.FILTER_ACCEPT;
            // Contained in its own inline rectangle — nothing below can break
            // the wrapper's line. (Disjoint from BLOCK_DISPLAYS, so the order
            // of the two tests is cost only: both read the cached `display`.)
            if (isAtomicInlineBox(child)) return NodeFilter.FILTER_REJECT;
            return isBlockBoundary(child) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
        },
    });
    return walker.nextNode() !== null;
}

/**
 * Whether `el` renders as a plain inline box. Strictly `display: inline` —
 * `inline-block` / `inline-flex` / `inline-grid` are excluded on purpose: they
 * are atomic boxes, laid out as a single unbreakable rectangle rather than as
 * text flowing with its neighbours, so their content is not part of the
 * surrounding sentence. `display: contents` is excluded too (it generates no box
 * of its own, and what its children render as is already the boundary
 * question `isBlockBoundary` answers).
 *
 * Detached elements / environments without computed style fall back to the
 * static tag set, the same degradation `isBlockBoundary` uses.
 *
 * Cached like `isBlockBoundary`, and for the same reason squared: `display`
 * rarely changes at runtime, a stale hit only degrades to static-tag precision,
 * and `isMergeableInline` asks this of *every element in a run's subtree* on
 * *every* scan — uncached that is one `getComputedStyle` per element per scan.
 */
const inlineBoxCache = new WeakMap<Element, boolean>();

function isInlineBox(el: HTMLElement): boolean {
    const cached = inlineBoxCache.get(el);
    if (cached !== undefined) return cached;
    const display = computedDisplay(el);
    const result =
        display === undefined
            ? !blockTagSet.has(el.tagName.toLowerCase())
            : INLINE_DISPLAYS.has(display);
    inlineBoxCache.set(el, result);
    return result;
}

/**
 * Whether `el` may be merged into a sibling run — the gate on run merging
 * (criterion 3 in `flushRun`). Two conditions on the whole subtree, `el`
 * included:
 *
 *   1. **every element in it is an inline box** — one block/inline-block
 *      descendant anywhere and the element is out (`<a><span>a</span><div/></a>`);
 *   2. **every leaf is a non-blank text node** — an element that bottoms out in
 *      anything else contributes a box the merged text can't account for, so it
 *      is out too: `<img>`, a `<br>`, an `<svg>`. The one exception is an empty
 *      shell (`isEmptyShell`: `<i></i>`, an empty citation marker), which is
 *      skipped like a comment — it holds nothing the sentence could lose.
 *
 * Branching is fine (that was the point of merging in the first place):
 * `<a><span>a</span></a>`, `<a>b<span>a</span></a>` and
 * `<a><span>a</span><span>b</span></a>` all qualify.
 *
 * Non-element nodes other than text — comments in particular — are simply
 * skipped: they render nothing, and a React `<!---->` marker between two spans
 * must not disqualify ordinary markup. Blank text nodes are skipped the same way
 * (the whitespace in `<span> <b>x</b> </span>`), but they cannot satisfy
 * condition 2 on their own — an element with no non-blank text anywhere inside
 * has nothing to merge and is rejected.
 *
 * `excludedTagSet` tags (`<code>`, `<pre>`, `<video>`, `<img>`, …) and editable
 * subtrees are rejected outright even when they do hold text: the marking scan
 * refuses to translate them, so their text must not qualify a run either. This
 * is what keeps `<div><code>foo()</code><code>bar()</code></div>` out of the
 * merged path.
 */
export function isMergeableInline(el: HTMLElement): boolean {
    // Ordered by cost, not by importance — all three reject, so the order only
    // decides how much is paid before the answer. `classify` has just resolved
    // this element's `display` (see computedDisplay), so this is a WeakMap hit,
    // and on a real page most element children are blocks and stop right here.
    if (!isInlineBox(el) && !isRubyInlineElement(el)) return false;
    // Its text is in another tree: `getTextNodesAndText` would never see it, so
    // merging would build a unit whose serialization silently omits it.
    // An EMPTY host (`<x-icon></x-icon>`) is unaffected — it already fails the
    // "every leaf is a non-blank text node" test below.
    if (isTranslatableShadowHost(el)) return false;
    if (isExcludedNodeType(el) || isEditable(el)) return false;
    let hasText = false;
    for (const child of el.childNodes) {
        if (child.nodeType === Node.TEXT_NODE) {
            if (contentValid(child)) hasText = true;
            continue;
        }
        // Comments and other non-element nodes render nothing — skip them.
        if (child.nodeType !== Node.ELEMENT_NODE) continue;
        // <rp> carries fallback parentheses (`(` / `)`) hidden with
        // `display:none` in ruby-capable browsers — neutral to merging, like a
        // comment.
        if ((child as HTMLElement).tagName === "RP") continue;
        if (isMergeableInline(child as HTMLElement)) {
            hasText = true; // a mergeable child always carries text of its own
            continue;
        }
        if (!isEmptyShell(child as HTMLElement)) return false;
    }
    return hasText;
}

/**
 * Whether `el` is an empty shell: an element whose subtree renders no content a
 * sentence could own — no non-blank text, no excluded tag (`<img>`, `<svg>`,
 * `<code>`, …), nothing editable, no shadow tree, no `<br>` and no block box.
 *
 * Such an element is neutral to run merging, the same way a comment is: it must
 * not qualify a run, and it must not disqualify one either. Pages scatter them
 * through ordinary prose as scaffolding — an empty `<span class="citation">`
 * opening a cited range, a footnote slot the framework has not filled, a CSS
 * icon — and letting one veto the merge cuts the sentence into one unit per
 * inline child. Its own `display` is deliberately not asked unless it is a block:
 * an empty `inline-flex` box carries no label, which is exactly why
 * `isAtomicTextUnit` does not call it atomic either.
 *
 * Only ever asked of elements that already failed `isMergeableInline`, on the
 * criterion-3 path, so the walk is off the common path entirely.
 */
function isEmptyShell(el: HTMLElement): boolean {
    const stack: HTMLElement[] = [el];
    while (stack.length > 0) {
        const cur = stack.pop()!;
        if (cur.tagName === "RP") continue;
        if (cur.tagName === "BR") return false;
        if (isExcludedNodeType(cur) || isEditable(cur)) return false;
        if (pageShadowRootOf(cur)) return false;
        if (!RUBY_INNER_TAGS.has(cur.tagName) && isBlockBoundary(cur)) return false;
        for (const child of cur.childNodes) {
            if (child.nodeType === Node.TEXT_NODE) {
                if (contentValid(child)) return false;
            } else if (child.nodeType === Node.ELEMENT_NODE) {
                stack.push(child as HTMLElement);
            }
        }
    }
    return true;
}

/**
 * Criterion 3 of `flushRun`: >= 2 mergeable elements (the rest empty shells),
 * or a lone mergeable `<ruby>` container. A lone `<ruby>` must NOT be
 * unwrapped by criterion 2: descending into `<ruby>` would insert the
 * translation inside the ruby box itself (breaking ruby layout or splitting
 * `<rb>` and `<rt>` into separate units).
 */
function isMergeableRun(elements: HTMLElement[]): boolean {
    if (elements.length === 0) return false;
    let mergeable = 0;
    let hasRuby = false;
    for (const el of elements) {
        if (isMergeableInline(el)) {
            mergeable++;
            if (isRubyContainer(el)) hasRuby = true;
        } else if (!isEmptyShell(el)) {
            return false;
        }
    }
    return mergeable > 1 || (mergeable === 1 && hasRuby);
}

type NodeKind = "text" | "passive" | "duo-marker" | "duo-indicator" | "br" | "block" | "inline";

function classify(node: ChildNode): NodeKind {
    if (node.nodeType === Node.TEXT_NODE) return "text";
    if (node.nodeType !== Node.ELEMENT_NODE) return "passive";
    const el = node as HTMLElement;
    // The translating indicator is transient scaffolding, not output: unlike
    // `duo-marker` it must not even set `sawSplitOrMarker`, or a container
    // re-segmented while a spinner is up would lose the whole-element path and
    // translate under a different cache key than the same container does when
    // nothing is in flight.
    if (isTranslateIndicator(el)) return "duo-indicator";
    if (
        el.classList.contains("duo-translation") ||
        el.classList.contains("duo-divide")
    ) {
        return "duo-marker";
    }
    if (el.tagName === "BR") return "br";
    // Covers both "is a block box" and "is an inline wrapper hiding block
    // descendants" — the latter must be a boundary so the scan descends into it.
    if (isSegmentBoundary(el)) return "block";
    return "inline";
}

/**
 * Split `container`'s direct children into translation units. Pure DOM read.
 *
 * Runs that do not qualify (see `flushRun`) do not become units — their element
 * children are returned in `descendChildren` instead, and the marking scan
 * visits them next.
 */
export function segmentParagraph(container: UnitContainer): SegmentScan {
    const units: TranslationUnit[] = [];
    const descendChildren: HTMLElement[] = [];

    let curNodes: ChildNode[] = [];
    let curHasText = false;
    let curTranslated = false;
    // Trailing <br> run (plus whitespace-only text between the brs).
    let brStreak: ChildNode[] = [];
    let brCount = 0;
    let sawSplitOrMarker = false;

    const flushRun = () => {
        const elementNodes: HTMLElement[] = [];
        for (const node of curNodes) {
            if (node.nodeType === Node.ELEMENT_NODE && (node as HTMLElement).tagName !== "BR") {
                elementNodes.push(node as HTMLElement);
            }
        }
        // Run qualification, in order:
        //   1. a valid direct text node → unit (the legacy path; serialization
        //      and therefore the translation-cache key stay byte-identical);
        //   2. no direct text but exactly one element node → *not* a unit,
        //      descend into it. This unwraps lone inline wrappers
        //      (`<div><span>text</span></div>`) so the container stays as tight
        //      as possible, the translation is inserted closest to the text,
        //      and the cache key matches what the whole-element path produced;
        //   3. no direct text, >= 2 mergeable element nodes (see
        //      `isMergeableInline`: all-inline subtree, every leaf a non-blank
        //      text node), and every other element in the run an empty shell
        //      (`isEmptyShell`) → one unit spanning the whole run. This is
        //      what makes `<div><span>Hello </span><span>world</span></div>` a
        //      single sentence-sized request instead of one request per span.
        //      One element that is neither is enough to disqualify the run — an
        //      `<img>` or a nested block between two spans means the run is page
        //      structure, not one sentence. Empty shells are neutral: they do
        //      not count toward the two (a lone text-bearing element next to
        //      one is still criterion 2's unwrap), and they do not veto;
        //   4. anything else → descend into the run's elements, each becoming a
        //      container of its own.
        //
        // `curTranslated` (an adjacent .duo-translation) qualifies the run on
        // its own, so a re-scan can never descend into our own output and
        // translate an already-translated run a second time. This is load
        // bearing on the <duo-span> highlight fallback: wrapping moves the run's
        // text into the spans and leaves the direct text nodes empty, so
        // criterion 1 stops firing and criterion 2 would "unwrap" straight into
        // our own output. The preferred Highlight-API path writes nothing to the
        // page and never produces that shape — the guard is the invariant, not
        // the workaround for one of the two paths.
        //
        // Criterion 1 is deliberately NOT gated by the mergeable test: a run
        // that owns its own sentence ("Use <a>the <b>new</b> API</a> now") is
        // one paragraph by every reading, and re-cutting it would both split
        // ordinary prose into three requests and change long-standing
        // translation-cache keys.
        //
        // The merge test sits behind the `||` short-circuit on purpose: the two
        // cheap flags answer for the overwhelming majority of runs, and this
        // walks the run's whole subtree.
        const qualifies = curHasText || curTranslated || isMergeableRun(elementNodes);
        if (qualifies) {
            units.push({
                container,
                nodes: curNodes,
                wholeElement: false,
                translated: curTranslated,
            });
        } else {
            descendChildren.push(...elementNodes);
        }
        curNodes = [];
        curHasText = false;
        curTranslated = false;
    };
    const resetBrStreak = () => {
        brStreak = [];
        brCount = 0;
    };

    for (const node of Array.from(container.childNodes)) {
        switch (classify(node)) {
            case "text":
                if (contentValid(node)) {
                    curHasText = true;
                    resetBrStreak();
                } else if (brCount > 0) {
                    // Whitespace between consecutive <br>s joins the streak.
                    brStreak.push(node);
                }
                curNodes.push(node);
                break;
            case "passive":
            case "inline":
                curNodes.push(node);
                resetBrStreak();
                break;
            case "br":
                brStreak.push(node);
                brCount++;
                curNodes.push(node);
                if (brCount >= SEGMENT_BR_SPLIT_MIN) {
                    // The streak sits at the tail of the run — drop it and split.
                    curNodes.length -= brStreak.length;
                    sawSplitOrMarker = true;
                    flushRun();
                    resetBrStreak();
                }
                break;
            case "block":
                flushRun();
                resetBrStreak();
                descendChildren.push(node as HTMLElement);
                break;
            case "duo-indicator":
                // Skipped entirely: not part of any unit, not a split, and no
                // trace left in the scan's flags.
                break;
            case "duo-marker":
                sawSplitOrMarker = true;
                if ((node as HTMLElement).classList.contains("duo-translation")) {
                    curTranslated = true;
                }
                // Never part of a unit's nodes.
                break;
        }
    }
    flushRun();

    // Legacy whole-element path: byte-identical serialization (and therefore
    // identical translation-cache keys) for plain paragraphs.
    if (units.length === 1 && descendChildren.length === 0 && !sawSplitOrMarker) {
        // Re-reading childNodes here would put a translating indicator straight
        // back into the unit the loop above was careful to keep it out of — and
        // `nodes` is what DOUBLE clones into the copy it sends to the provider,
        // and what the insertion anchor is picked from.
        units[0].nodes = Array.from(container.childNodes).filter(n => !isTranslateIndicator(n));
        units[0].wholeElement = true;
    }

    return { units, descendChildren };
}

