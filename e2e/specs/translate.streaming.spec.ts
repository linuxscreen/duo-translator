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
