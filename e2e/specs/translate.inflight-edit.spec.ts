import type { Locator, Page } from '@playwright/test';
import { sendAction, waitForContentScripts } from '../common/utils';
import { test, expect } from '../fixtures/extension';
import { mockTranslateProviders, ZH, type TranslateRecorder } from '../mocks/translateRoutes';

// The page owns the nodes a request was read from and may edit them before the
// answer is back: a userscript annotates a word, a highlighter wraps one, a
// framework renders the paragraph again, a counter ticks. The answer must be
// written to the run as it stands THEN — in DOUBLE at its end rather than in the
// middle of the sentence, in SINGLE without mixing translation and source.
//
// Requests are held, the paragraph is edited underneath them, then they are
// released. SINGLE is checked again after a restore: once a mix has been
// recorded as the source, "show original" cannot get the page's text back.

/** Wrap `word` the way Katakana Terminator does: splitText, then a <ruby>. */
function annotate(p: Element, word: string): void {
    const text = [...p.childNodes].find((n) => n.nodeType === 3 && (n as Text).data.includes(word)) as Text;
    const target = text.splitText(text.data.indexOf(word));
    target.splitText(word.length);
    const ruby = document.createElement('ruby');
    target.replaceWith(ruby);
    ruby.append(target, document.createElement('rt'));
}

interface Case {
    id: string;
    /** Element the case is made of; the runs under test are inside it. */
    html: string;
    /** What the page does while the request is out. */
    edit: (el: Element) => void;
    /** Page text afterwards, run by run in document order. */
    runs: string[];
    /** The words survive the edit: DOUBLE has nothing to ask a provider again. */
    sameWords: boolean;
}

const CASES: Case[] = [
    {
        id: 'middle',
        html: '<p id="middle">Middle case: the quick brown fox jumps over the dog.</p>',
        edit: (el) => (window as any).annotate(el, 'brown'),
        runs: ['Middle case: the quick brown fox jumps over the dog.'],
        sameWords: true,
    },
    {
        // The remembered node is left empty, which used to pull the
        // translation in front of the whole sentence.
        id: 'leading',
        html: '<p id="leading">Leading case: the slow green turtle sleeps all day.</p>',
        edit: (el) => (window as any).annotate(el, 'Leading'),
        runs: ['Leading case: the slow green turtle sleeps all day.'],
        sameWords: true,
    },
    {
        id: 'rebuilt',
        html: '<p id="rebuilt">Rebuilt case: a <b>framework</b> renders the paragraph again.</p>',
        edit: (el) => { el.innerHTML = 'Rebuilt case: a <b>framework</b> renders the paragraph again.'; },
        runs: ['Rebuilt case: a framework renders the paragraph again.'],
        sameWords: true,
    },
    {
        id: 'appended',
        html: '<p id="appended">Appended case: the summary ends here.</p>',
        edit: (el) => el.insertAdjacentHTML('beforeend', '<a> Read the full story.</a>'),
        runs: ['Appended case: the summary ends here. Read the full story.'],
        sameWords: false,
    },
    {
        id: 'rewritten',
        html: '<p id="rewritten">Rewritten case: the match has not started yet.</p>',
        edit: (el) => { (el.firstChild as Text).data = 'Rewritten case: the home team won by two goals.'; },
        runs: ['Rewritten case: the home team won by two goals.'],
        sameWords: false,
    },
    {
        // No text changes at all, but SINGLE moves the run's elements around:
        // it must not bring back the one the page took out.
        id: 'icon',
        html: '<p id="icon">Icon case: press <img alt="" data-v="1"> to open the menu.</p>',
        edit: (el) => { el.querySelector('img')!.outerHTML = '<img alt="" data-v="2">'; },
        runs: ['Icon case: press to open the menu.'],
        sameWords: true,
    },
    {
        // The runs are untouched; the block between them, which bounds the
        // SINGLE write-back of both, is a new element.
        id: 'neighbour',
        html: '<div id="neighbour">Neighbour case: text before.<p>Neighbour block.</p>Neighbour text after.</div>',
        edit: (el) => { el.querySelector('p')!.outerHTML = '<p>Neighbour block.</p>'; },
        runs: ['Neighbour case: text before.', 'Neighbour block.', 'Neighbour text after.'],
        sameWords: true,
    },
];

async function open(page: Page): Promise<void> {
    await page.goto('/inflight-edit.html');
    await page.evaluate(`window.annotate = ${annotate.toString()}`);
}

async function insert(page: Page, html: string): Promise<void> {
    await page.locator('#host').evaluate((host, markup) => host.insertAdjacentHTML('beforeend', markup), html);
}

/** How often text containing `words` was sent, whatever markup it went out with. */
const sent = (recorder: TranslateRecorder, words: string) =>
    recorder.texts.filter((t) => t.replace(/<[^>]*>/g, '').includes(words)).length;

/** The element as a reader sees it: translations in ⟦⟧, indicators left out, no sentinel. */
function rendered(target: Locator): Promise<string> {
    return target.evaluate((el, zh) => {
        const walk = (node: Node): string => {
            if (node.nodeType === 3) return (node as Text).data;
            const e = node as Element;
            if (e.nodeName === 'DUO-LOADING' || e.classList?.contains('duo-divide')) return '';
            const inner = [...node.childNodes].map(walk).join('');
            return e.classList?.contains('duo-translation') ? `⟦${inner}⟧` : inner;
        };
        return walk(el).replaceAll(zh, '').replace(/\s+/g, ' ').trim();
    }, ZH);
}

/** SINGLE: text nodes that are not exactly one translation. */
function notTranslatedOnce(target: Locator): Promise<string[]> {
    return target.evaluate((el, zh) => {
        const out: string[] = [];
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
            const text = (walker.currentNode as Text).data;
            if (text.trim() !== '' && text.split(zh).length !== 2) out.push(text);
        }
        return out;
    }, ZH);
}

/** Remember whether our output was ever on screen inside `target`, however briefly. */
async function watchForOutput(target: Locator): Promise<() => Promise<boolean>> {
    await target.evaluate((el, zh) => {
        new MutationObserver(() => {
            if (el.textContent!.includes(zh)) (el as HTMLElement).dataset.seen = '1';
        }).observe(el, { childList: true, characterData: true, subtree: true });
    }, ZH);
    return () => target.evaluate((el) => (el as HTMLElement).dataset.seen === '1');
}

test.describe('@inflight-edit the page edits a paragraph while its request is out', () => {
    let recorder: TranslateRecorder;

    test.beforeEach(async ({ context }) => {
        recorder = await mockTranslateProviders(context);
    });

    /** Insert every case, edit them all with the requests held, and let go. */
    async function editAllInFlight(page: Page): Promise<void> {
        const release = recorder.hold();
        await insert(page, CASES.map((c) => c.html).join(''));
        for (const c of CASES) await expect.poll(() => sent(recorder, c.runs[0].split(':')[0])).toBeGreaterThan(0);
        for (const c of CASES) await page.locator(`#${c.id}`).evaluate(c.edit);
        // Another paragraph arriving makes a whole scan of #host go by while
        // the requests are still out. It used to drop the note that a text was
        // rewritten, and to leave a discarded paragraph observed and never
        // reported again.
        await insert(page, '<p id="bystander">Bystander paragraph, never edited.</p>');
        await expect.poll(() => sent(recorder, 'Bystander')).toBe(1);
        release();
    }

    test('double: every translation ends up behind its own run', async ({ page, seedConfig, serviceWorker }) => {
        await seedConfig();
        await open(page);
        await expect(page.locator('#ready > .duo-translation')).toHaveCount(1);

        await editAllInFlight(page);
        for (const c of CASES) {
            await expect.poll(() => rendered(page.locator(`#${c.id}`)), c.id)
                .toBe(c.runs.map((run) => `${run}⟦${run}⟧`).join(''));
        }
        for (const c of CASES.filter((it) => it.sameWords && it.runs.length === 1)) {
            expect(sent(recorder, c.runs[0].split(':')[0]), c.id).toBe(1);
        }

        await sendAction(serviceWorker, 'showOriginal');
        for (const c of CASES) {
            await expect.poll(() => rendered(page.locator(`#${c.id}`)), c.id).toBe(c.runs.join(''));
        }
    });

    for (const service of ['google', 'microsoft']) {
        test(`single (${service}): nothing is mixed up, and the original comes back`, async ({ page, seedConfig, serviceWorker }) => {
            await seedConfig({ config_viewStrategy: 'single', config_translateService: service });
            await open(page);
            await expect(page.locator('#ready')).toContainText(ZH);

            await editAllInFlight(page);
            for (const c of CASES) {
                const target = page.locator(`#${c.id}`);
                await expect.poll(() => notTranslatedOnce(target), c.id).toEqual([]);
                expect(await rendered(target), c.id).toBe(c.runs.join(''));
            }
            expect(recorder.texts.some((t) => t.includes(ZH))).toBe(false);

            await sendAction(serviceWorker, 'showOriginal');
            for (const c of CASES) {
                await expect.poll(() => page.locator(`#${c.id}`).evaluate((el) => el.textContent!.replace(/\s+/g, ' ')), c.id)
                    .toBe(c.runs.join(''));
            }
            await expect(page.locator('#icon img')).toHaveCount(1);
            await expect(page.locator('#icon img')).toHaveAttribute('data-v', '2');
        });
    }

    for (const view of ['double', 'single']) {
        // Something that changes during EVERY request must not void every
        // answer, or the paragraph is never translated.
        test(`${view}: a paragraph with a running counter is still translated`, async ({ page, seedConfig, serviceWorker }) => {
            await seedConfig({ config_viewStrategy: view });
            await open(page);
            await expect(page.locator('#ready')).toContainText(ZH);

            const release = recorder.hold();
            await insert(page, '<p id="counter">The sale ends in <span>100</span> seconds, order now.</p>');
            const counter = page.locator('#counter');
            await expect.poll(() => sent(recorder, 'ends in 100')).toBe(1);
            const seen = await watchForOutput(counter);
            await counter.locator('> span').evaluate((el) => { el.textContent = '99'; });

            // The first answer lands; the follow-up is held to look at the
            // page in between.
            release();
            const releaseFollowUp = recorder.hold();
            await expect.poll(() => sent(recorder, 'ends in 99')).toBe(1);
            expect(await seen()).toBe(true);
            if (view === 'double') {
                // Outdated, but up until its successor is in.
                await expect(counter.locator('> .duo-translation')).toContainText('100');
            }
            releaseFollowUp();

            const now = 'The sale ends in 99 seconds, order now.';
            await expect.poll(() => rendered(counter)).toBe(view === 'double' ? `${now}⟦${now}⟧` : now);
            if (view === 'single') await expect.poll(() => notTranslatedOnce(counter)).toEqual([]);

            // One more tick, which takes our text node out of the span, and
            // "show original" before the page has gone quiet: 98, not "9899".
            await counter.locator('> span').first().evaluate((el) => { el.textContent = '98'; });
            await sendAction(serviceWorker, 'showOriginal');
            await expect(counter).toHaveText('The sale ends in 98 seconds, order now.');
        });

        test(`${view}: edited again while it is being translated again`, async ({ page, seedConfig, serviceWorker }) => {
            await seedConfig({ config_viewStrategy: view });
            await open(page);
            await insert(page, '<p id="again">First sentence about the harbour.</p>');
            const again = page.locator('#again');
            await expect(again).toContainText(ZH);

            const release = recorder.hold();
            await again.evaluate((el) => el.insertAdjacentHTML('beforeend', '<i> Second sentence about boats.</i>'));
            await expect.poll(() => sent(recorder, 'about boats')).toBe(1);
            await again.locator('> i').first().evaluate((el) => (window as any).annotate(el, 'sentence'));
            release();

            const now = 'First sentence about the harbour. Second sentence about boats.';
            await expect.poll(() => rendered(again)).toBe(view === 'double' ? `${now}⟦${now}⟧` : now);
            if (view === 'single') await expect.poll(() => notTranslatedOnce(again)).toEqual([]);
            expect(recorder.texts.some((t) => t.includes(ZH))).toBe(false);

            await sendAction(serviceWorker, 'showOriginal');
            await expect(again.locator('.duo-translation')).toHaveCount(0);
            await expect(again).toHaveText(now);
        });

        // With page translation off no rescan starts a translation, so an
        // answer that had to be thrown away has to be asked for again by the
        // gesture's own path.
        test(`${view}: a paragraph translated by hand is not left untranslated`, async ({ page, seedConfig, serviceWorker }) => {
            await seedConfig({
                config_viewStrategy: view,
                config_defaultStrategy: 'never',
                config_doubleTapModifier: 'ctrl',
                config_doubleTapToggleParagraph: true,
                config_doubleTapTranslateSelection: false,
                config_doubleTapTranslateInput: false,
            });
            await open(page);
            await waitForContentScripts(serviceWorker, 2);
            const byHand = page.locator('#byhand');

            const release = recorder.hold();
            await byHand.hover({ position: { x: 5, y: 8 } });
            await page.keyboard.press('Control');
            await page.keyboard.press('Control');
            await expect.poll(() => sent(recorder, 'the old wording')).toBe(1);
            // New nodes, new words: nothing left to recognize the run by.
            await byHand.evaluate((el) => { el.innerHTML = 'Rendered anew: <b>different</b> words.'; });
            release();

            const now = 'Rendered anew: different words.';
            await expect.poll(() => rendered(byHand)).toBe(view === 'double' ? `${now}⟦${now}⟧` : now);
            if (view === 'single') await expect.poll(() => notTranslatedOnce(byHand)).toEqual([]);
            // Only what was asked for.
            await expect(page.locator('#ready')).not.toContainText(ZH);
        });
    }

    // The paragraph already shows our text, so its source is only on record —
    // and the record is out of date for the words the page has just replaced.
    test('single: restoring a paragraph reworded while it is being translated again', async ({ page, seedConfig, serviceWorker }) => {
        await seedConfig({ config_viewStrategy: 'single' });
        await open(page);
        await insert(page, '<p id="reworded">First sentence about the harbour.</p>');
        const reworded = page.locator('#reworded');
        await expect(reworded).toContainText(ZH);

        const release = recorder.hold();
        await reworded.evaluate((el) => el.insertAdjacentHTML('beforeend', '<i> Second sentence about boats.</i>'));
        await expect.poll(() => sent(recorder, 'about boats')).toBe(1);
        await reworded.evaluate((el) => { (el.firstChild as Text).data = 'The harbour is closed.'; });

        // The answer is up, its follow-up is not in yet.
        release();
        const releaseFollowUp = recorder.hold();
        await expect.poll(() => rendered(reworded)).toBe('First sentence about the harbour. Second sentence about boats.');
        await sendAction(serviceWorker, 'showOriginal');
        await expect(reworded).toHaveText('The harbour is closed. Second sentence about boats.');
        releaseFollowUp();
    });

    // The copy got an answer for one of its runs only, and that one needs no
    // translation: nothing was written, and its other run is still to be sent.
    test('double: a replaced element with one run in the target language and one run grown is still translated', async ({ page, seedConfig }) => {
        await seedConfig({ config_viewStrategy: 'double' });
        await open(page);
        await expect(page.locator('#ready')).toContainText(ZH);
        recorder.detectAs('zh-CN', (text) => text.includes('HTTP/1.1'));

        const release = recorder.hold();
        await insert(page, '<h3 id="copied">HTTP/1.1<br><br>Slower because of handshakes.</h3>');
        await expect.poll(() => sent(recorder, 'because of handshakes')).toBe(1);
        await page.locator('#copied').evaluate((el) => {
            el.outerHTML = '<h3 id="copied">HTTP/1.1<br><br>Slower because of handshakes. Retransmissions add more.</h3>';
        });
        // The rescan has been past the copy, so no later one picks it up.
        await insert(page, '<p>Marker behind the copy.</p>');
        await expect.poll(() => sent(recorder, 'Marker behind')).toBe(1);
        release();

        await expect(page.locator('#copied > .duo-translation')).toContainText('Retransmissions add more');
        await expect(page.locator('#copied > .duo-translation')).toHaveCount(1);
        await expect(page.locator('duo-loading')).toHaveCount(0);
    });

    test('single: a paragraph still being written is not overwritten half-way', async ({ page, seedConfig }) => {
        await seedConfig({ config_viewStrategy: 'single' });
        await open(page);
        await expect(page.locator('#ready')).toContainText(ZH);

        const release = recorder.hold();
        await insert(page, '<p id="streamed">The answer starts here</p>');
        const streamed = page.locator('#streamed');
        await expect.poll(() => sent(recorder, 'The answer starts here')).toBe(1);
        const seen = await watchForOutput(streamed);
        await streamed.evaluate((el) => { (el.firstChild as Text).data += ' and is complete now.'; });
        release();
        const releaseFollowUp = recorder.hold();

        await expect.poll(() => sent(recorder, 'and is complete now')).toBe(1);
        expect(await seen()).toBe(false);
        releaseFollowUp();
        await expect(streamed).toHaveText(`${ZH}The answer starts here and is complete now.`);
    });

    test('single: restoring a paragraph the page has added to keeps its order', async ({ page, seedConfig, serviceWorker }) => {
        await seedConfig({ config_viewStrategy: 'single' });
        await open(page);
        await insert(page, '<p id="grown">Restored first sentence.</p>');
        const grown = page.locator('#grown');
        await expect(grown).toContainText(ZH);

        // Held, so the restore meets a paragraph whose addition has not been
        // translated yet.
        const release = recorder.hold();
        await grown.evaluate((el) => el.insertAdjacentHTML('beforeend', '<i> Added by the page.</i>'));
        await expect.poll(() => sent(recorder, 'Added by the page')).toBe(1);
        await sendAction(serviceWorker, 'showOriginal');
        await expect(page.locator('#ready')).not.toContainText(ZH);
        release();
        await expect(grown).toHaveText('Restored first sentence. Added by the page.');
    });

    for (const view of ['double', 'single']) {
        test(`${view}: an answer landing after "show original" is not written`, async ({ page, seedConfig, serviceWorker }) => {
            await seedConfig({ config_viewStrategy: view });
            // Held from the start: these are the requests of the automatic
            // translation on load, which nobody could abort.
            const release = recorder.hold();
            await open(page);
            await expect.poll(() => sent(recorder, 'The outer page was scanned')).toBe(1);
            await sendAction(serviceWorker, 'showOriginal');
            await expect(page.locator('duo-loading')).toHaveCount(0);
            release();

            // Nothing to wait FOR here. Give a late answer ample time: from the
            // background it is one message away.
            await page.waitForTimeout(1000);
            expect(await rendered(page.locator('#ready'))).toBe('The outer page was scanned once this has a translation.');
            await expect(page.locator('#ready')).not.toContainText(ZH);
            expect(sent(recorder, 'The outer page was scanned')).toBe(1);

            // And the page can still be translated.
            await sendAction(serviceWorker, 'translate');
            await expect(page.locator('#ready')).toContainText(ZH);
        });
    }

    test('double: inside a shadow root and a sub-frame', async ({ page, seedConfig }) => {
        await seedConfig();
        await open(page);
        const child = page.frameLocator('iframe');
        await expect(page.locator('#shadow-article .duo-translation')).toHaveCount(1);
        await expect(child.locator('#ready > .duo-translation')).toHaveCount(1);

        const release = recorder.hold();
        const words = 'the quick brown fox jumps over the dog.';
        for (const [article, id] of [[page.locator('#shadow-article'), 'shadow'], [child.locator('#answer'), 'frame']] as const) {
            await article.evaluate((el, html) => el.insertAdjacentHTML('beforeend', html), `<p id="${id}">In a ${id}, ${words}</p>`);
            await expect.poll(() => sent(recorder, `In a ${id}`)).toBe(1);
        }
        await page.locator('#shadow').evaluate(annotate, 'brown');
        await child.locator('#frame').evaluate(annotate, 'brown');
        release();

        await expect.poll(() => rendered(page.locator('#shadow'))).toBe(`In a shadow, ${words}⟦In a shadow, ${words}⟧`);
        await expect.poll(() => rendered(child.locator('#frame'))).toBe(`In a frame, ${words}⟦In a frame, ${words}⟧`);
    });
});
