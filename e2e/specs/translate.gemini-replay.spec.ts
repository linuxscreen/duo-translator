import type { Page } from '@playwright/test';
import { test, expect } from '../fixtures/extension';
import { mockTranslateProviders, ZH, type TranslateRecorder } from '../mocks/translateRoutes';

// Replays one answer recorded on gemini.google.com (gemini-replay.json) through
// a port of Gemini's renderer (gemini-renderer.js), so the page treats our
// translations exactly as Gemini does: detached from a <p> on every pass,
// a heading or table replaced by a fresh copy, text revealed by a CSS fade-in
// and finally unwrapped. The port reproduces every recorded pass byte for byte.
//
// Debug streaming problems on Gemini here, not on the live site (it detects
// automated test traffic). The recorder, the port check and the fixture
// generator live in .dev/gemini-replay/ (see its README); ask before recording
// another answer.

interface Probe {
    /** CSS animations that (re)started on a node inside one of our translations. */
    restarts: number;
    /** Frames in which a block that had shown a translation showed none. */
    vanished: Array<[number, string]>;
    /** Frames in which a block showed more than one translation. */
    doubled: Array<[number, string]>;
}

/** Watches, frame by frame, what the reader sees of the answer. */
async function installProbe(page: Page): Promise<void> {
    await page.evaluate(() => {
        const probe = { restarts: 0, vanished: [] as Array<[number, string]>, doubled: [] as Array<[number, string]> };
        document.addEventListener(
            'animationstart',
            (e) => {
                if ((e.target as Element).closest?.('.duo-translation')) probe.restarts++;
            },
            true,
        );
        const OWN = '.duo-translation, .duo-divide, duo-loading';
        const BLOCK = 'p, li, h1, h2, h3, h4, h5, h6, td, th';
        const shown = new Set<string>();
        const t0 = performance.now();
        const tick = () => {
            const answer = document.getElementById('answer');
            if (answer) {
                for (const el of answer.querySelectorAll(BLOCK)) {
                    if (el.closest('.duo-translation') || el.querySelector(BLOCK)) continue;
                    const key = [...el.childNodes]
                        .filter((n) => !(n instanceof Element && n.matches(OWN)))
                        .map((n) => n.textContent)
                        .join('')
                        .replace(/\s+/g, ' ')
                        .trim();
                    if (!key) continue;
                    const n = el.querySelectorAll('.duo-translation').length;
                    const t = Math.round(performance.now() - t0);
                    if (n > 0) shown.add(key);
                    else if (shown.has(key)) probe.vanished.push([t, key.slice(0, 40)]);
                    if (n > 1) probe.doubled.push([t, key.slice(0, 40)]);
                }
            }
            requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
        (window as unknown as { __probe: typeof probe }).__probe = probe;
    });
}

const readProbe = (page: Page) => page.evaluate(() => (window as unknown as { __probe: Probe }).__probe);

/** Leaf blocks of the answer with how many translations each one holds. */
const translationsPerBlock = (page: Page) =>
    page.evaluate(() => {
        const BLOCK = 'p, li, h1, h2, h3, h4, h5, h6, td, th';
        const out: Array<[string, number]> = [];
        for (const el of document.querySelectorAll(`#answer ${BLOCK.split(', ').join(', #answer ')}`)) {
            if (el.closest('.duo-translation') || el.closest('pre, code, button, elicitations') || el.querySelector(BLOCK)) continue;
            const text = [...el.childNodes]
                .filter((n) => !(n instanceof Element && n.matches('.duo-translation, .duo-divide, duo-loading')))
                .map((n) => n.textContent)
                .join('')
                .trim();
            if (text) out.push([text.slice(0, 40), el.querySelectorAll('.duo-translation').length]);
        }
        return out;
    });

test.describe('@streaming @gemini-replay a recorded Gemini answer, replayed through its renderer', () => {
    let recorder: TranslateRecorder;

    test.beforeEach(async ({ context, page, seedConfig }) => {
        recorder = await mockTranslateProviders(context);
        await seedConfig();
        // The whole answer in view: every block is translated while it streams.
        await page.setViewportSize({ width: 1000, height: 4000 });
        await page.goto('/gemini-replay.html');
        await expect(page.locator('#ready > .duo-translation')).toHaveCount(1);
        await installProbe(page);
        await page.evaluate(() => (window as unknown as { __replay: { start(): Promise<void> } }).__replay.start());
    });

    test('our translations never replay the page reveal animation', async ({ page }) => {
        await expect.poll(() => page.locator('#answer .duo-translation').count()).toBeGreaterThan(10);
        await page.waitForTimeout(2500);
        const probe = await readProbe(page);
        expect(probe.restarts).toBe(0);
    });

    test('every block ends with one translation, and none blinks out while the answer streams', async ({ page }) => {
        await expect.poll(async () => (await translationsPerBlock(page)).filter(([, n]) => n !== 1)).toEqual([]);
        await page.waitForTimeout(2500);
        expect((await translationsPerBlock(page)).filter(([, n]) => n !== 1)).toEqual([]);
        const probe = await readProbe(page);
        expect(probe.vanished).toEqual([]);
        expect(probe.doubled).toEqual([]);
        expect(recorder.texts.some((t) => t.includes(ZH))).toBe(false);
    });

    test('the answer is not sent again when its last pass rebuilds every paragraph', async ({ page }) => {
        // The replay has finished: its last pass unwrapped the per-word spans
        // of every paragraph. Positive sync point first, then past the settle
        // window (1 s) in which a re-translation would go out.
        await expect.poll(async () => (await translationsPerBlock(page)).filter(([, n]) => n !== 1)).toEqual([]);
        await page.waitForTimeout(2500);
        const seen = new Set<string>();
        const repeated = recorder.texts.filter((t) => seen.has(t) || !seen.add(t));
        expect(repeated).toEqual([]);
    });
});
