import type { Page } from '@playwright/test';
import { sendAction, waitForContentScripts } from '../common/utils';
import { test, expect } from '../fixtures/extension';
import { mockTranslateProviders, ZH, type TranslateRecorder } from '../mocks/translateRoutes';

// A streamed answer (ChatGPT, Gemini) renders a paragraph before its sentence
// is complete. When all it holds is one inline wrapper, the scan unwraps it and
// marks the innermost text-bearing element as a paragraph of its own; when the
// rest of the sentence arrives, the <p> becomes a unit whose run contains that
// element. The inner mark has to go, or the leading word is translated on its
// own and — in DOUBLE — its translation is cloned into the sentence's and sent
// to the provider a second time.
//
// Assertions read the request payloads as well as the page: a translation of
// our own output is only visible there once the echo guard has run.

const BOLD = '<span><strong style="display:contents">Flutter</strong></span>';
const REST =
    ' is an open-source UI framework created by Google. Developers write it in ' +
    '<span><strong style="display:contents">Dart</strong></span>, a programming language.';

/** A new paragraph holding only its first inline piece. */
async function startParagraph(page: Page, id: string, html: string): Promise<void> {
    await page.evaluate(({ id, html }) => {
        const p = document.createElement('p');
        p.id = id;
        p.innerHTML = html;
        document.getElementById('answer')!.appendChild(p);
    }, { id, html });
}

/** The next chunk of the stream, appended to the paragraph. */
async function streamInto(page: Page, id: string, html: string): Promise<void> {
    await page.evaluate(({ id, html }) => {
        const chunk = document.createElement('div');
        chunk.innerHTML = html;
        document.getElementById(id)!.append(...chunk.childNodes);
    }, { id, html });
}

const sentOwnOutput = (recorder: TranslateRecorder) => recorder.texts.some((t) => t.includes(ZH));

test.describe('@streaming a paragraph that grows after its first piece was marked', () => {
    let recorder: TranslateRecorder;

    test.beforeEach(async ({ context, seedConfig }) => {
        recorder = await mockTranslateProviders(context);
        await seedConfig();
    });

    test('double: the lone bold word stops being a unit once the sentence arrives', async ({ page }) => {
        await page.goto('/streaming.html');
        await expect(page.locator('#ready > .duo-translation')).toHaveCount(1);

        await startParagraph(page, 's1', BOLD);
        // Precondition: the lone wrapper was unwrapped and <strong> translated on its own.
        await expect(page.locator('#s1 strong .duo-translation')).toHaveCount(1);
        recorder.reset();

        await streamInto(page, 's1', REST);
        const translation = page.locator('#s1 > .duo-translation');
        await expect(translation).toHaveCount(1);
        await expect(translation).toContainText('Flutter');
        await expect(translation).toContainText('a programming language');
        await expect(page.locator('#s1 strong .duo-translation')).toHaveCount(0);
        await expect(translation).not.toContainText(ZH + ZH);
        expect(sentOwnOutput(recorder)).toBe(false);
    });

    test('double: a sentence streamed span by span merges back into one unit (Gemini)', async ({ page }) => {
        await page.goto('/streaming.html');
        await expect(page.locator('#ready > .duo-translation')).toHaveCount(1);

        await startParagraph(page, 's2', '<b>Customer Operations:</b>');
        await expect(page.locator('#s2 b .duo-translation')).toHaveCount(1);
        recorder.reset();

        // The second element is what tips the <p> into a unit.
        await streamInto(page, 's2', '<span> Systems that go beyond answering FAQs to process refunds,</span>');
        await expect(page.locator('#s2 > .duo-translation')).toHaveCount(1);
        await streamInto(page, 's2', '<span> verify inventory, and update shipping records.</span>');

        const translation = page.locator('#s2 > .duo-translation');
        await expect(translation).toContainText('update shipping records');
        await expect(translation).toHaveCount(1);
        await expect(translation).toContainText('Customer Operations:');
        await expect(page.locator('#s2 b .duo-translation, #s2 > span .duo-translation')).toHaveCount(0);
        expect(sentOwnOutput(recorder)).toBe(false);
    });

    test('double: a result arriving after its container was swallowed is dropped', async ({ page }) => {
        await page.goto('/streaming.html');
        await expect(page.locator('#ready > .duo-translation')).toHaveCount(1);

        const release = recorder.hold();
        await startParagraph(page, 's3', BOLD);
        // The <strong>'s request is out, held, with its marker on the page.
        await expect.poll(() => recorder.texts.some((t) => t.includes('Flutter'))).toBe(true);
        await expect(page.locator('#s3 duo-loading')).not.toHaveCount(0);

        await streamInto(page, 's3', REST);
        // The rescan has run: the sentence's own request is out too.
        await expect.poll(() => recorder.texts.some((t) => t.includes('a programming language'))).toBe(true);
        release();

        await expect(page.locator('#s3 > .duo-translation')).toHaveCount(1);
        // Both batches have settled once every marker is down; only then does
        // the absence below say anything.
        await expect(page.locator('#s3 duo-loading')).toHaveCount(0);
        await expect(page.locator('#s3 strong .duo-translation')).toHaveCount(0);
    });

    test('single: the swallowed word is restored before the sentence is read', async ({ page, seedConfig }) => {
        await seedConfig({ config_viewStrategy: 'single', config_translateService: 'microsoft' });
        await page.goto('/streaming.html');
        await expect(page.locator('#ready')).toContainText(ZH);

        await startParagraph(page, 's4', BOLD);
        await expect(page.locator('#s4 strong')).toHaveText(`${ZH}Flutter`);
        recorder.reset();

        await streamInto(page, 's4', REST);
        await expect(page.locator('#s4')).toContainText(`${ZH} is an open-source`);
        await expect(page.locator('#s4 strong').first()).toHaveText(`${ZH}Flutter`);
        await expect(page.locator('#s4')).not.toContainText(ZH + ZH);
        expect(sentOwnOutput(recorder)).toBe(false);
    });

    test('with page translation off while it streams, turning it on translates the sentence once', async ({ page, seedConfig, serviceWorker }) => {
        await seedConfig({ config_defaultStrategy: 'never' });
        await page.goto('/streaming.html');
        await waitForContentScripts(serviceWorker, 1);

        // The scan marks with the switch off too, and marks are invisible from
        // the page — so there is no sync point for "the <strong> got marked".
        // These waits outlast the 50 ms mutation debounce plus the scan; the
        // reverse check (fix removed) is what shows they are enough.
        await startParagraph(page, 's5', BOLD);
        await page.waitForTimeout(400);
        await streamInto(page, 's5', REST);
        await page.waitForTimeout(400);
        recorder.reset();

        await sendAction(serviceWorker, 'translate');
        await expect(page.locator('#s5 > .duo-translation')).toHaveCount(1);
        await expect(page.locator('duo-loading')).toHaveCount(0);
        await expect(page.locator('#s5 strong .duo-translation')).toHaveCount(0);
        // "Flutter" went out once, inside the sentence — not also on its own.
        expect(recorder.texts.filter((t) => t.includes('Flutter'))).toHaveLength(1);
    });
});

// A paragraph the page keeps writing is translated once it has gone quiet,
// not once per step (main/dom/settle.ts). Before, every 50 ms mutation wave
// re-sent the growing paragraph, and every in-place text change restored and
// re-translated it on the spot. The mock answers instantly, so a step only
// lands while a request is out when a spec holds it there.
//
// Streams run inside the page (one evaluate per stream) so their cadence is the
// page's timers, not Playwright round trips.
test.describe('@streaming a paragraph still being written waits until it goes quiet', () => {
    let recorder: TranslateRecorder;

    test.beforeEach(async ({ context, seedConfig }) => {
        recorder = await mockTranslateProviders(context);
        await seedConfig();
    });

    test('double: a paragraph streamed span by span is sent when it goes quiet, not every step (Gemini)', async ({ page }) => {
        await page.goto('/streaming.html');
        await expect(page.locator('#ready > .duo-translation')).toHaveCount(1);
        recorder.reset();

        // Two elements from the start, so the <p> is the unit throughout.
        await page.evaluate(async () => {
            const p = document.createElement('p');
            p.id = 'g1';
            p.innerHTML = '<b>Customer Operations:</b><span> Systems that</span>';
            document.getElementById('answer')!.appendChild(p);
            for (let i = 1; i <= 12; i++) {
                await new Promise((r) => setTimeout(r, 40));
                const span = document.createElement('span');
                span.textContent = ` step${i}`;
                p.appendChild(span);
            }
        });

        const translation = page.locator('#g1 > .duo-translation');
        await expect(translation).toContainText('step12');
        await expect(translation).toHaveCount(1);
        await expect(page.locator('#g1 duo-loading')).toHaveCount(0);
        const sent = recorder.texts.filter((t) => t.includes('Customer Operations'));
        // The first state may still go out — one change is no evidence of
        // streaming, and the gate only knows after the second. After that,
        // one request, with the final text.
        expect(sent.length).toBeLessThanOrEqual(2);
        expect(sent.at(-1)).toContain('step12');
    });

    test('double: text growing in place while its first state is out is translated once more, with its final text (ChatGPT)', async ({ page }) => {
        await page.goto('/streaming.html');
        await expect(page.locator('#ready > .duo-translation')).toHaveCount(1);
        recorder.reset();

        const release = recorder.hold();
        await page.evaluate(() => {
            const p = document.createElement('p');
            p.id = 'c1';
            p.textContent = 'Flutter is';
            document.getElementById('answer')!.appendChild(p);
        });
        await expect.poll(() => recorder.texts.some((t) => t.includes('Flutter'))).toBe(true);
        // The stream goes on while the first state's request is out — the
        // guard used to drop these steps, and nothing after them came to
        // pick the final text up.
        await page.evaluate(async () => {
            const text = document.getElementById('c1')!.firstChild as Text;
            for (let i = 1; i <= 6; i++) {
                await new Promise((r) => setTimeout(r, 120));
                text.data += ` step${i}`;
            }
        });
        release();

        const translation = page.locator('#c1 > .duo-translation');
        await expect(translation).toContainText('step6');
        await expect(translation).toHaveCount(1);
        await expect(page.locator('#c1 duo-loading')).toHaveCount(0);
        // The first state, then the final text once it went quiet.
        expect(recorder.texts.filter((t) => t.includes('Flutter'))).toHaveLength(2);
        expect(sentOwnOutput(recorder)).toBe(false);
    });

    test('single: text growing in place while its first state is out ends up translated, page text intact', async ({ page, seedConfig }) => {
        await seedConfig({ config_viewStrategy: 'single', config_translateService: 'microsoft' });
        await page.goto('/streaming.html');
        await expect(page.locator('#ready')).toContainText(ZH);
        recorder.reset();

        const release = recorder.hold();
        await page.evaluate(() => {
            const p = document.createElement('p');
            p.id = 'c2';
            p.textContent = 'Flutter is';
            document.getElementById('answer')!.appendChild(p);
        });
        await expect.poll(() => recorder.texts.some((t) => t.includes('Flutter'))).toBe(true);
        await page.evaluate(async () => {
            const text = document.getElementById('c2')!.firstChild as Text;
            for (let i = 1; i <= 6; i++) {
                await new Promise((r) => setTimeout(r, 120));
                text.data += ` step${i}`;
            }
        });
        // The write-back of the first state lands on a text node the page has
        // since rewritten. The repair must take the page's text from the
        // records, not from the node — which by then holds our translation.
        release();

        await expect(page.locator('#c2')).toHaveText(`${ZH}Flutter is step1 step2 step3 step4 step5 step6`);
        await expect(page.locator('#c2')).not.toContainText(ZH + ZH);
        expect(recorder.texts.filter((t) => t.includes('Flutter'))).toHaveLength(2);
        expect(sentOwnOutput(recorder)).toBe(false);
    });

    test('the answer receiving its next paragraph does not hold back the finished one', async ({ page }) => {
        await page.goto('/streaming.html');
        await expect(page.locator('#ready > .duo-translation')).toHaveCount(1);

        // p1 streams briefly and stops; p2 starts right after and keeps going
        // for seconds. p2 is appended to the shared answer container — a change
        // to an ANCESTOR of p1, which must not count as p1 still changing.
        await page.evaluate(() => {
            const answer = document.getElementById('answer')!;
            const stream = async (id: string, steps: number, gap: number) => {
                const p = document.createElement('p');
                p.id = id;
                p.innerHTML = `<b>${id}:</b><span> begins</span>`;
                answer.appendChild(p);
                for (let i = 1; i <= steps; i++) {
                    await new Promise((r) => setTimeout(r, gap));
                    const span = document.createElement('span');
                    span.textContent = ` ${id}-step${i}`;
                    p.appendChild(span);
                }
            };
            (window as any).__p2done = false;
            void stream('p1', 5, 60).then(async () => {
                await stream('p2', 25, 200);
                (window as any).__p2done = true;
            });
        });

        await expect(page.locator('#p1 > .duo-translation')).toContainText('p1-step5');
        expect(await page.evaluate(() => (window as any).__p2done)).toBe(false);
        await expect(page.locator('#p2 > .duo-translation')).toContainText('p2-step25');
    });
});

// Gemini's final render passes at the end of an answer remove every child of a
// <p> it did not create — our divide and translation — and leave its own
// nodes alone. The records still described those runs exactly, so the rescan
// planned them `skip` and the translations never came back.
test.describe('@streaming the page removing our translation from a paragraph', () => {
    let recorder: TranslateRecorder;

    test.beforeEach(async ({ context, seedConfig }) => {
        recorder = await mockTranslateProviders(context);
        await seedConfig();
    });

    test('double: a translation stripped from an unchanged paragraph is put back before the next paint, without a request', async ({ page }) => {
        await page.goto('/streaming.html');
        await expect(page.locator('#ready > .duo-translation')).toHaveCount(1);
        recorder.reset();

        const restored = await page.evaluate(async () => {
            const p = document.getElementById('ready')!;
            const translation = p.querySelector(':scope > .duo-translation')!;
            const divide = p.querySelector(':scope > .duo-divide')!;
            divide.remove();
            translation.remove();
            // The content script's observer callback was queued by the removal,
            // ahead of this continuation — and before any rendering step.
            await Promise.resolve();
            return {
                same: p.querySelector(':scope > .duo-translation') === translation,
                order: translation.previousSibling === divide,
            };
        });
        expect(restored).toEqual({ same: true, order: true });

        // Nothing else follows: the rescan the removal queued plans it `skip`.
        await page.waitForTimeout(400);
        await expect(page.locator('#ready > .duo-translation')).toHaveCount(1);
        expect(recorder.requests).toBe(0);
    });

    test('double: a translation stripped while the page rebuilt the run with the same words is put back without a request', async ({ page }) => {
        await page.goto('/streaming.html');
        await expect(page.locator('#ready > .duo-translation')).toHaveCount(1);
        recorder.reset();

        // Gemini's last render pass of an answer: every child of the <p>
        // replaced by new nodes carrying the same text, ours gone with them.
        const restored = await page.evaluate(async () => {
            const p = document.getElementById('ready')!;
            const translation = p.querySelector(':scope > .duo-translation')!;
            const words = (p.firstChild as Text).data;
            const head = words.slice(0, 20);
            const span = document.createElement('span');
            span.textContent = words.slice(20);
            p.replaceChildren(document.createTextNode(head), span);
            await Promise.resolve();
            return p.querySelector(':scope > .duo-translation') === translation;
        });
        expect(restored).toBe(true);

        await page.waitForTimeout(400);
        await expect(page.locator('#ready > .duo-translation')).toHaveCount(1);
        expect(recorder.requests).toBe(0);
    });

    test('double: a translation stripped from a paragraph the page also changed stays up until its replacement is in', async ({ page }) => {
        await page.goto('/streaming.html');
        await expect(page.locator('#ready > .duo-translation')).toHaveCount(1);
        recorder.reset();

        // Gemini appending a source chip to a finished paragraph: one render
        // pass that removes our nodes and changes the run.
        const putBack = await page.evaluate(async () => {
            const p = document.getElementById('ready')!;
            const translation = p.querySelector(':scope > .duo-translation')!;
            p.querySelector(':scope > .duo-divide')!.remove();
            translation.remove();
            p.append(' And one more sentence arrived.');
            await Promise.resolve();
            return p.querySelector(':scope > .duo-translation') === translation;
        });
        // The old translation is back before the next paint — the paragraph is
        // never left untranslated while its successor is on the way.
        expect(putBack).toBe(true);

        const translation = page.locator('#ready > .duo-translation');
        await expect(translation).toContainText('one more sentence');
        await expect(translation).toHaveCount(1);
        expect(recorder.texts.filter((t) => t.includes('proves the page was scanned'))).toHaveLength(1);
    });
});

// Gemini streams an answer by putting each chunk into the <p> as a
// display:none span and fading it in IN PLACE — a class flip, which produces no
// mutation record. While only the bold lead word is visible, criterion 3 has
// one visible element and splits the run; each chunk then got its own
// translation as it faded in (the IntersectionObserver was the only thing that
// noticed), and a cached `display: none` kept the <p> from merging afterwards.
test.describe('@streaming a paragraph whose hidden chunks are shown in place (Gemini)', () => {
    let recorder: TranslateRecorder;

    test.beforeEach(async ({ context, seedConfig }) => {
        recorder = await mockTranslateProviders(context);
        await seedConfig();
    });

    /** Record where every translation we insert lands: [parent tag, parent id]. */
    async function watchTranslations(page: Page): Promise<void> {
        await page.evaluate(() => {
            const landed: string[] = [];
            (window as any).__landed = landed;
            new MutationObserver((records) => {
                for (const r of records) {
                    r.addedNodes.forEach((n) => {
                        if ((n as Element).classList?.contains('duo-translation')) {
                            const parent = r.target as Element;
                            landed.push(`${parent.tagName}#${parent.id}`);
                        }
                    });
                }
            }).observe(document.getElementById('answer')!, { childList: true, subtree: true });
        });
    }

    const landed = (page: Page) => page.evaluate(() => (window as any).__landed as string[]);

    test('double: chunks inserted at once and shown one by one are translated with their paragraph, not each on its own', async ({ page }) => {
        await page.goto('/streaming.html');
        await expect(page.locator('#ready > .duo-translation')).toHaveCount(1);
        await watchTranslations(page);
        recorder.reset();

        await page.evaluate(async () => {
            const p = document.createElement('p');
            p.id = 'f1';
            p.innerHTML = '<b>Hash tables</b>' + [1, 2, 3, 4, 5, 6]
                .map((i) => `<span style="display:none"> chunk${i}</span>`).join('');
            document.getElementById('answer')!.appendChild(p);
            // Shown one by one — style only, no mutation record.
            for (const span of Array.from(p.querySelectorAll('span'))) {
                await new Promise((r) => setTimeout(r, 150));
                (span as HTMLElement).style.display = '';
            }
        });

        const translation = page.locator('#f1 > .duo-translation');
        await expect(translation).toContainText('chunk6');
        await expect(translation).toHaveCount(1);
        await expect(page.locator('#f1 duo-loading')).toHaveCount(0);
        // The lead word alone may have gone out before anything else showed —
        // it is indistinguishable from a visible message among hidden
        // alternatives. A shown chunk never does.
        expect((await landed(page)).filter((at) => at.startsWith('SPAN'))).toEqual([]);
        await expect(page.locator('#f1 span .duo-translation, #f1 b .duo-translation')).toHaveCount(0);
    });

    test('double: chunks streamed in hidden and shown a moment later never get a translation of their own', async ({ page }) => {
        await page.goto('/streaming.html');
        await expect(page.locator('#ready > .duo-translation')).toHaveCount(1);
        await watchTranslations(page);
        recorder.reset();

        await page.evaluate(async () => {
            const p = document.createElement('p');
            p.id = 'f2';
            p.innerHTML = '<b>Skip lists</b>';
            document.getElementById('answer')!.appendChild(p);
            const shown: Promise<void>[] = [];
            // Chunks arrive every 30 ms and fade in 300 ms later: the lead word
            // is alone on its line for a while, long enough for a translation
            // of it to land if nothing held it back.
            for (let i = 1; i <= 10; i++) {
                await new Promise((r) => setTimeout(r, 30));
                const span = document.createElement('span');
                span.style.display = 'none';
                span.textContent = ` chunk${i}`;
                p.appendChild(span);
                shown.push(new Promise((r) => setTimeout(() => { span.style.display = ''; r(); }, 300)));
            }
            await Promise.all(shown);
        });

        const translation = page.locator('#f2 > .duo-translation');
        await expect(translation).toContainText('chunk10');
        await expect(translation).toHaveCount(1);
        await expect(page.locator('#f2 duo-loading')).toHaveCount(0);
        // Not even the lead word: its line was still being written.
        expect((await landed(page)).filter((at) => at !== 'P#f2')).toEqual([]);
        expect(recorder.texts.filter((t) => t.includes('Skip lists')).length).toBeLessThanOrEqual(2);
    });
});

// A batch that writes nothing — every result dropped as an echo of its source —
// used to leave its containers PENDING and still observed. The next rescan's
// hand-off (ORIGINAL + observe) was then a no-op: the IntersectionObserver had
// already reported the element and never reported it again while it stayed in
// view, so the paragraph was never translated however much it grew. Gemini's
// streamed paragraphs start with exactly such a state ("HTTP/1.1").
test.describe('@streaming a paragraph whose first state comes back unchanged', () => {
    let recorder: TranslateRecorder;

    test.beforeEach(async ({ context, seedConfig }) => {
        recorder = await mockTranslateProviders(context);
        await seedConfig();
    });

    test('double: it is translated once it grows', async ({ page }) => {
        await page.goto('/streaming.html');
        await expect(page.locator('#ready > .duo-translation')).toHaveCount(1);
        recorder.reset();
        recorder.echo((t) => t.includes('HTTP/1.1') && !t.includes('persistent'));

        await page.evaluate(() => {
            const p = document.createElement('p');
            p.id = 'e1';
            p.textContent = 'HTTP/1.1';
            document.getElementById('answer')!.appendChild(p);
        });
        await expect.poll(() => recorder.texts.some((t) => t.includes('HTTP/1.1'))).toBe(true);
        // The batch is over (its marker is down) and wrote nothing.
        await expect(page.locator('#e1 duo-loading')).toHaveCount(0);
        await expect(page.locator('#e1 > .duo-translation')).toHaveCount(0);

        await page.evaluate(() => {
            document.getElementById('e1')!.append(' standardized persistent connections and chunked transfer.');
        });
        await expect(page.locator('#e1 > .duo-translation')).toContainText('persistent connections');
    });
});

// The page re-assigning the text of a translated paragraph (characterData).
// Gemini's last render pass of an answer does this to every paragraph, mostly
// with the same words; the repair used to restore and re-translate, taking each
// translation down for a request's worth of time.
test.describe('@streaming a translated paragraph whose text the page re-assigns', () => {
    let recorder: TranslateRecorder;

    test.beforeEach(async ({ context, seedConfig }) => {
        recorder = await mockTranslateProviders(context);
        await seedConfig();
    });

    /** Count frames in which #ready showed no translation, from now on. */
    async function watchVanish(page: Page): Promise<void> {
        await page.evaluate(() => {
            const w = window as any;
            w.__vanished = 0;
            const tick = () => {
                if (!document.querySelector('#ready > .duo-translation')) w.__vanished++;
                w.__raf = requestAnimationFrame(tick);
            };
            w.__raf = requestAnimationFrame(tick);
        });
    }
    const vanished = (page: Page) => page.evaluate(() => (window as any).__vanished as number);

    test('double: the same words written again cost nothing', async ({ page }) => {
        await page.goto('/streaming.html');
        await expect(page.locator('#ready > .duo-translation')).toHaveCount(1);
        await watchVanish(page);
        recorder.reset();

        await page.evaluate(() => {
            const text = document.getElementById('ready')!.firstChild as Text;
            text.data = text.data;
        });
        await page.waitForTimeout(600);
        await expect(page.locator('#ready > .duo-translation')).toHaveCount(1);
        expect(recorder.requests).toBe(0);
        expect(await vanished(page)).toBe(0);
    });

    test('double: changed words replace the translation without taking it down first', async ({ page }) => {
        await page.goto('/streaming.html');
        await expect(page.locator('#ready > .duo-translation')).toHaveCount(1);
        await watchVanish(page);
        recorder.reset();

        await page.evaluate(() => {
            const text = document.getElementById('ready')!.firstChild as Text;
            text.data = 'This paragraph was rewritten in place by the page.';
        });
        const translation = page.locator('#ready > .duo-translation');
        await expect(translation).toContainText('rewritten in place');
        await expect(translation).toHaveCount(1);
        expect(recorder.texts.filter((t) => t.includes('rewritten in place'))).toHaveLength(1);
        expect(await vanished(page)).toBe(0);
    });
});

// Gemini's streaming renderer diffs every render pass against the page, and
// only div / p / ul / ol / li are diffed child by child. Any other element — a
// heading, a table — is kept only while it equals its fresh render and is
// replaced with that render the moment it does not. Our translation, or just
// our translating indicator, is what makes it unequal: the answer's heading
// was replaced on every pass, lost its translation each time and started over,
// so it blinked for as long as the answer streamed.
test.describe('@streaming an element the page replaces with a fresh copy whenever it differs (Gemini)', () => {
    let recorder: TranslateRecorder;

    test.beforeEach(async ({ context, seedConfig }) => {
        recorder = await mockTranslateProviders(context);
        await seedConfig();
    });

    const HEADING = '<h2 data-path="h">How HTTPS Works</h2>';

    async function insert(page: Page, html: string): Promise<void> {
        await page.evaluate((html) => {
            const tpl = document.createElement('template');
            tpl.innerHTML = html;
            document.getElementById('answer')!.append(tpl.content);
        }, html);
    }

    /**
     * Gemini's render pass, every 30 ms for `ms`: the element at `selector` is
     * kept while it equals `html` and replaced with a fresh render of it
     * otherwise. Resolves with how many times it was replaced.
     */
    function renderPasses(page: Page, selector: string, html: string, ms: number): Promise<number> {
        return page.evaluate(({ selector, html, ms }) => new Promise<number>((resolve) => {
            let replaced = 0;
            const timer = setInterval(() => {
                const el = document.querySelector(selector)!;
                const tpl = document.createElement('template');
                tpl.innerHTML = html;
                const fresh = tpl.content.firstElementChild!;
                if (!el.isEqualNode(fresh)) {
                    el.replaceWith(fresh);
                    replaced++;
                }
            }, 30);
            setTimeout(() => {
                clearInterval(timer);
                resolve(replaced);
            }, ms);
        }), { selector, html, ms });
    }

    /** Count frames, from now on, in which nothing matches `selector`. */
    async function watchMissing(page: Page, selector: string): Promise<void> {
        await page.evaluate((selector) => {
            const w = window as any;
            w.__missing = 0;
            const tick = () => {
                if (!document.querySelector(selector)) w.__missing++;
                requestAnimationFrame(tick);
            };
            requestAnimationFrame(tick);
        }, selector);
    }
    const missing = (page: Page) => page.evaluate(() => (window as any).__missing as number);

    test('double: a translated heading replaced on every pass keeps its translation, without a request', async ({ page }) => {
        await page.goto('/streaming.html');
        await insert(page, HEADING);
        await expect(page.locator('[data-path="h"] > .duo-translation')).toHaveCount(1);
        await watchMissing(page, '[data-path="h"] > .duo-translation');
        recorder.reset();

        const replaced = await renderPasses(page, '[data-path="h"]', HEADING, 900);
        // The page really did replace it, every pass: our translation is what
        // makes it differ from its fresh render.
        expect(replaced).toBeGreaterThan(10);
        await page.waitForTimeout(300);
        await expect(page.locator('[data-path="h"] > .duo-translation')).toHaveCount(1);
        expect(await missing(page)).toBe(0);
        expect(recorder.requests).toBe(0);
    });

    test('double: a heading replaced while its request is out gets that answer — one request, the indicator up throughout', async ({ page }) => {
        await page.goto('/streaming.html');
        await expect(page.locator('#ready > .duo-translation')).toHaveCount(1);
        recorder.reset();

        const release = recorder.hold();
        await insert(page, HEADING);
        await expect.poll(() => recorder.texts.some((t) => t.includes('How HTTPS Works'))).toBe(true);
        await expect(page.locator('[data-path="h"] > duo-loading')).toHaveCount(1);
        await watchMissing(page, '[data-path="h"] > duo-loading, [data-path="h"] > .duo-translation');

        // The indicator alone makes the heading differ: replaced every pass
        // while the request is out, and on after it lands.
        const passes = renderPasses(page, '[data-path="h"]', HEADING, 1200);
        await page.waitForTimeout(600);
        release();
        expect(await passes).toBeGreaterThan(10);

        await expect(page.locator('duo-loading')).toHaveCount(0);
        await expect(page.locator('[data-path="h"] > .duo-translation')).toHaveCount(1);
        expect(recorder.texts.filter((t) => t.includes('How HTTPS Works'))).toHaveLength(1);
        expect(await missing(page)).toBe(0);
    });

    test('double: a table cell whose copy says more keeps its translation until the longer one replaces it', async ({ page }) => {
        const table = (cell: string) =>
            `<table data-path="t"><tbody><tr><td>Speed and latency</td><td>${cell}</td></tr></tbody></table>`;
        await page.goto('/streaming.html');
        await insert(page, table('Slower because of handshakes.'));
        await expect(page.locator('[data-path="t"] td > .duo-translation')).toHaveCount(2);
        await watchMissing(page, '[data-path="t"] td:nth-child(2) > .duo-translation');
        recorder.reset();

        const replaced = await renderPasses(page, '[data-path="t"]', table('Slower because of handshakes. Retransmissions add more.'), 900);
        expect(replaced).toBeGreaterThan(10);

        const cell = page.locator('[data-path="t"] td:nth-child(2) > .duo-translation');
        await expect(cell).toContainText('Retransmissions add more');
        await expect(cell).toHaveCount(1);
        await expect(page.locator('[data-path="t"] td:nth-child(1) > .duo-translation')).toHaveCount(1);
        expect(recorder.texts.filter((t) => t.includes('Retransmissions'))).toHaveLength(1);
        expect(recorder.texts.filter((t) => t.includes('Speed and latency'))).toHaveLength(0);
        expect(await missing(page)).toBe(0);
    });
});
