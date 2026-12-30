import { sendAction } from '../common/utils';
import { test, expect } from '../fixtures/extension';
import { mockTranslateProviders, ZH } from '../mocks/translateRoutes';

// Logical-paragraph segmentation: a container with direct text AND block
// children (or <br><br> separators) is split into per-run translation units,
// each with its translation inserted right after the run — not one blob at
// the container bottom.
test.describe('@segments logical paragraphs (mocked providers)', () => {
    test.beforeEach(async ({ context, seedConfig }) => {
        await mockTranslateProviders(context);
        await seedConfig();
    });

    test('text + list + text: each run and each <li> gets its own adjacent translation', async ({ page }) => {
        await page.goto('/segments.html');

        // The leading run's translation sits between the leading text and the <ul>.
        await expect(page.locator('#mixed > .duo-translation').first()).toContainText(ZH);
        const firstIsBeforeList = await page.evaluate(() => {
            const div = document.querySelector('#mixed')!;
            const first = div.querySelector(':scope > .duo-translation');
            return first?.nextElementSibling?.tagName === 'UL';
        });
        expect(firstIsBeforeList).toBe(true);

        // Each list item is its own unit.
        await expect(page.locator('#li1 .duo-translation')).toContainText(ZH);
        await expect(page.locator('#li1 .duo-translation')).toContainText('First list item');
        await expect(page.locator('#li2 .duo-translation')).toContainText(ZH);

        // The trailing run's translation is the container's last element.
        await expect(page.locator('#mixed > .duo-translation')).toHaveCount(2);
        const trailingIsLast = await page.evaluate(() => {
            const div = document.querySelector('#mixed')!;
            const last = div.lastElementChild;
            return last?.classList.contains('duo-translation') === true;
        });
        expect(trailingIsLast).toBe(true);

        // Run translations never contain list text (units don't overlap).
        await expect(page.locator('#mixed > .duo-translation').first()).toContainText('Leading introduction');
        await expect(page.locator('#mixed > .duo-translation').first()).not.toContainText('First list item');
        await expect(page.locator('#mixed > .duo-translation').last()).toContainText('Trailing conclusion');
        await expect(page.locator('#mixed > .duo-translation').last()).not.toContainText('list item');
    });

    test('<br><br> splits into two units; a single <br> does not', async ({ page }) => {
        await page.goto('/segments.html');

        // Double break: two translations, each adjacent to its own run.
        await expect(page.locator('#brsplit > .duo-translation')).toHaveCount(2);
        await expect(page.locator('#brsplit > .duo-translation').first()).toContainText('First visual');
        await expect(page.locator('#brsplit > .duo-translation').first()).not.toContainText('Second visual');
        await expect(page.locator('#brsplit > .duo-translation').last()).toContainText('Second visual');
        const firstBeforeBreak = await page.evaluate(() => {
            const div = document.querySelector('#brsplit')!;
            const first = div.querySelector(':scope > .duo-translation');
            // The next element after the first translation is the splitting <br>
            // (a bare br, not our .duo-divide).
            const next = first?.nextElementSibling;
            return next?.tagName === 'BR' && !next.classList.contains('duo-divide');
        });
        expect(firstBeforeBreak).toBe(true);

        // Soft line break: still one unit containing both lines.
        await expect(page.locator('#softbr > .duo-translation')).toHaveCount(1);
        await expect(page.locator('#softbr > .duo-translation')).toContainText('line one');
        await expect(page.locator('#softbr > .duo-translation')).toContainText('line two');
    });

    test('a container with no direct text is still ONE unit spanning its inline children', async ({ page }) => {
        await page.goto('/segments.html');

        // One translation for the whole sentence, not one per inline child.
        await expect(page.locator('#inlineonly .duo-translation')).toHaveCount(1);
        const translation = page.locator('#inlineonly > .duo-translation');
        await expect(translation).toContainText(ZH);
        // The request carried the whole run, so the echoed original proves the
        // inline children were translated together.
        await expect(translation).toContainText('A sentence split across');
        await expect(translation).toContainText('children.');
        // It is inserted after the run, as the container's last element.
        const isLast = await page.evaluate(
            () => document.querySelector('#inlineonly')!.lastElementChild?.classList.contains('duo-translation') === true,
        );
        expect(isLast).toBe(true);

        // A lone inline wrapper is unwrapped: the span owns the translation.
        await expect(page.locator('#lonespan > .duo-translation')).toHaveCount(1);
        await expect(page.locator('#lonewrapper > .duo-translation')).toHaveCount(0);
    });

    test('a cited sentence closed by a source chip is ONE unit; the chip leaves the run', async ({ page }) => {
        await page.goto('/segments.html');

        // The chip is translated on its own — wait for it as the sync point, so
        // the negative assertions below run after the whole paragraph settled.
        await expect(page.locator('#cited x-chips .duo-translation')).toHaveCount(1);

        // One translation for the sentence, carrying every citation span.
        const translation = page.locator('#cited > .duo-translation');
        await expect(translation).toHaveCount(1);
        await expect(translation).toContainText('Frameworks:');
        await expect(translation).toContainText('Engineers build agents with');
        await expect(translation).toContainText('CrewAI');
        // The chip's label is not part of the sentence.
        await expect(translation).not.toContainText('Dataiku');
        // Not one translation per inline child — the regression shape.
        await expect(page.locator('#cited > b .duo-translation, #cited > span .duo-translation')).toHaveCount(0);
    });

    test('a span-wrapped sentence threaded through inline <code> is ONE unit', async ({ page }) => {
        await page.goto('/segments.html');

        const translation = page.locator('#codeinline > .duo-translation');
        await expect(translation).toHaveCount(1);
        await expect(translation).toContainText('Code Implementation:');
        await expect(translation).toContainText('codes/pipeline.py');
        await expect(translation).toContainText('completely unchanged.');
        // The old whitelist let each <code> veto the merge: one translation per span.
        await expect(page.locator('#codeinline > span .duo-translation, #codeinline > b .duo-translation')).toHaveCount(0);
    });

    test('an inline-block <li> row is translated item by item', async ({ page }) => {
        await page.goto('/segments.html');

        await expect(page.locator('#crumbs li .duo-translation')).toHaveCount(2);
        await expect(page.locator('#crumbs li').first().locator('.duo-translation')).toContainText('Getting started');
        await expect(page.locator('#crumbs li').first().locator('.duo-translation')).not.toContainText('Installation');
        await expect(page.locator('#crumbs > .duo-translation')).toHaveCount(0);
    });

    test('inline glossary terms rendered as styled-as-text <button>s stay ONE sentence', async ({ page }) => {
        await page.goto('/segments.html');

        // One translation for the whole sentence, both terms inside it. The
        // regression shape is three fragments here (cut at each term), so the
        // count and the content together can only pass when it is one unit.
        const translation = page.locator('#glossary > .duo-translation');
        await expect(translation).toHaveCount(1);
        await expect(translation).toContainText(ZH);
        await expect(translation).toContainText('through full');
        await expect(translation).toContainText('ACID');
        await expect(translation).toContainText('compliance. It uses');
        await expect(translation).toContainText('MVCC');
        await expect(translation).toContainText('rarely slows down writes.');
        // The terms are not translated on their own.
        await expect(page.locator('#glossary response-element .duo-translation')).toHaveCount(0);
    });

    test('a lone <ruby> is translated beside the annotation, never inside it', async ({ page }) => {
        await page.goto('/segments.html');

        const translation = page.locator('#loneruby > .duo-translation');
        await expect(translation).toHaveCount(1);
        await expect(translation).toContainText(ZH);
        await expect(translation).toContainText('スポーツ');
        // The original's own <ruby>, not the copy inside the translation.
        await expect(page.locator('#loneruby > ruby .duo-translation')).toHaveCount(0);
    });

    test('restore removes all unit translations and keeps the original intact; re-translate restores them', async ({ page, serviceWorker }) => {
        await page.goto('/segments.html');
        await expect(page.locator('#mixed > .duo-translation')).toHaveCount(2);

        await sendAction(serviceWorker, 'showOriginal');
        await expect(page.locator('.duo-translation')).toHaveCount(0);
        await expect(page.locator('#mixed')).toContainText('Leading introduction text');
        await expect(page.locator('#li1')).toContainText('First list item with some words.');
        await expect(page.locator('#mixed')).toContainText('Trailing conclusion text');

        await sendAction(serviceWorker, 'translate');
        await expect(page.locator('#mixed > .duo-translation')).toHaveCount(2);
        await expect(page.locator('#li1 .duo-translation')).toContainText(ZH);
    });
});
