// Quiescence tracking: is a container's content still being written?
//
// A streamed AI answer (ChatGPT, Gemini, ...) grows one paragraph in a few
// dozen steps over a second or two. Translating every intermediate state costs
// one provider request per step — none of them cache hits, since the text is
// different every time — and in the characterData path a flash of the original
// per step as well. What we want instead is to translate a paragraph once its
// content has stopped moving.
//
// There is no cross-site "streaming" signal to listen for: every chat UI marks
// it differently (ChatGPT's class names are build hashes), and learning when a
// stream ENDS would take attribute observation or polling, both of which the
// pipeline gave up on purpose. The DOM already says it in the records we do
// observe, though: the same subtree changing again and again at short
// intervals. So the rule is generic:
//
//   - a container whose content changed in ONE observer batch is processed
//     right away — a first change carries no evidence of streaming, and a
//     blanket delay would slow every dynamic page down;
//   - from the SECOND batch within `quietMs` on, it is "still being written"
//     and waits until it has been quiet for `quietMs`;
//   - content that never goes quiet (a ticker, a live chat line) is let through
//     once every `maxDeferMs` instead of never.
//
// Keys are whatever the caller attributes a change to (content.ts uses the
// nearest paragraph container). A change to an ANCESTOR is not a change to
// its descendants: an answer container receiving its next paragraph does not
// keep the finished ones above it waiting.
//
// Measured on the two sites that prompted this (2026-11): the longest gap
// between two steps of one paragraph was 294 ms on Gemini and 481 ms on
// ChatGPT, so a 1000 ms quiet window has twice the margin. The long pauses
// (web search, "Thinking") all happen before the first word, never mid-
// paragraph.

export const SETTLE_QUIET_MS = 1000;
export const SETTLE_MAX_DEFER_MS = 8000;

interface Streak {
    /** When the current run of changes started (or was last let through). */
    since: number;
    /** The latest change. */
    last: number;
    /** Batches in the current run. */
    changes: number;
}

export interface SettleTracker {
    /**
     * One observer batch changed `key`'s content at `now`. Call it once per
     * batch per key — the count is of batches, not of records, since one
     * render step routinely produces a burst of records.
     */
    note(key: object, now: number): void;
    /**
     * Milliseconds `key` should still wait before it is processed; 0 means now.
     *
     * Not a pure read: a run that has been held back for `maxDeferMs` is let
     * through (0) and its count restarts, which is what throttles never-quiet
     * content to one pass per `maxDeferMs` rather than one per batch.
     */
    delay(key: object, now: number): number;
}

export function createSettleTracker(
    quietMs: number = SETTLE_QUIET_MS,
    maxDeferMs: number = SETTLE_MAX_DEFER_MS,
): SettleTracker {
    // Weak: keys are page nodes, and a container the page drops must not be
    // pinned by its activity history.
    const streaks = new WeakMap<object, Streak>();
    return {
        note(key, now) {
            const s = streaks.get(key);
            if (!s || now - s.last >= quietMs) {
                streaks.set(key, { since: now, last: now, changes: 1 });
                return;
            }
            s.last = now;
            s.changes++;
        },
        delay(key, now) {
            const s = streaks.get(key);
            if (!s || s.changes < 2) return 0;
            const quietIn = s.last + quietMs - now;
            if (quietIn <= 0) return 0;
            const capIn = s.since + maxDeferMs - now;
            if (capIn <= 0) {
                s.since = now;
                s.changes = 1;
                return 0;
            }
            return Math.min(quietIn, capIn);
        },
    };
}
