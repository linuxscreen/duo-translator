// Unit tests for main/dom/settle.ts — "is the page still writing this?",
// answered from how often its content changed, with time passed in explicitly.
import { describe, it, expect } from "vitest";
import { createSettleTracker } from "@/main/dom/settle";

const QUIET = 1000;
const MAX = 8000;

describe("createSettleTracker", () => {
    it("lets a key that never changed through", () => {
        const t = createSettleTracker(QUIET, MAX);
        expect(t.delay({}, 0)).toBe(0);
    });

    it("lets a single change through at once — a first change is no evidence of streaming", () => {
        const t = createSettleTracker(QUIET, MAX);
        const key = {};
        t.note(key, 100);
        expect(t.delay(key, 150)).toBe(0);
    });

    it("holds a key changed in a second batch until it has been quiet for the whole window", () => {
        const t = createSettleTracker(QUIET, MAX);
        const key = {};
        t.note(key, 0);
        t.note(key, 40);
        expect(t.delay(key, 50)).toBe(990);
        // Every further change pushes the deadline out.
        t.note(key, 300);
        expect(t.delay(key, 400)).toBe(900);
        expect(t.delay(key, 1299)).toBe(1);
        expect(t.delay(key, 1300)).toBe(0);
    });

    it("starts counting afresh after a quiet window", () => {
        const t = createSettleTracker(QUIET, MAX);
        const key = {};
        t.note(key, 0);
        t.note(key, 40);
        // Quiet for a full window: the next change is a first change again.
        t.note(key, 1040);
        expect(t.delay(key, 1050)).toBe(0);
        t.note(key, 1100);
        expect(t.delay(key, 1100)).toBe(1000);
    });

    it("a gap of exactly the window breaks the run", () => {
        const t = createSettleTracker(QUIET, MAX);
        const key = {};
        t.note(key, 0);
        t.note(key, QUIET);
        expect(t.delay(key, QUIET)).toBe(0);
    });

    it("lets never-quiet content through once per max deferral, not never", () => {
        const t = createSettleTracker(QUIET, MAX);
        const key = {};
        let now = 0;
        const passes: number[] = [];
        // A ticker changing every 200 ms for 20 s.
        for (; now <= 20_000; now += 200) {
            t.note(key, now);
            if (t.delay(key, now) === 0) passes.push(now);
        }
        // The first change, then one pass per MAX.
        expect(passes).toEqual([0, 8000, 16_000]);
    });

    it("never asks to wait past the max deferral", () => {
        const t = createSettleTracker(QUIET, MAX);
        const key = {};
        t.note(key, 0);
        for (let now = 200; now <= 7800; now += 200) t.note(key, now);
        // Quiet would be at 8800; the cap is at 8000.
        expect(t.delay(key, 7800)).toBe(200);
    });

    it("keeps keys apart — a change to one says nothing about another", () => {
        const t = createSettleTracker(QUIET, MAX);
        const a = {};
        const b = {};
        t.note(a, 0);
        t.note(a, 40);
        t.note(b, 40);
        expect(t.delay(a, 50)).toBeGreaterThan(0);
        expect(t.delay(b, 50)).toBe(0);
    });
});
