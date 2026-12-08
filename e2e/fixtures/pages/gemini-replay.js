// Replays the recorded Gemini answer in gemini-replay.json through gemini-renderer.js.
//
//   await window.__replay.start({ speed })   resolves once the answer is finalized
//   window.__replay.events                   what the page did, with timestamps
//
// Passes run at their recorded offsets (divided by `speed`). The two passes that
// finalize the answer are triggered by the reveal animation finishing, as on the
// real site. Component placeholders (<response-element>) are filled the way
// Gemini's Angular components filled them: asynchronously after the pass, with a
// table re-rendered (its <table> replaced) on every pass.
(function () {
    'use strict';
    const R = window.GeminiRenderer;
    const replay = { events: [], started: false, done: false };
    const log = (what) => replay.events.push([Math.round(performance.now()), what]);

    function parse(html) {
        const host = document.createElement('div');
        host.innerHTML = html;
        return host.firstElementChild;
    }

    function parseChildren(html) {
        const tpl = document.createElement('template');
        tpl.innerHTML = html;
        return tpl.content;
    }

    const applied = new WeakMap();

    /** What Gemini's components do to their placeholders after a pass. */
    function renderComponents(root, contents) {
        [...root.querySelectorAll('response-element')].forEach((el, k) => {
            const html = contents[k];
            if (html === undefined) return;
            if (el.childElementCount === 0) {
                el.className = el.classList.contains('md-has-block-component') ? 'no-md md-has-block-component' : 'no-md';
                el.replaceChildren(parseChildren(html));
                applied.set(el, html);
                return;
            }
            const table = el.querySelector('table');
            if (table) {
                const next = parseChildren(html).querySelector('table');
                if (next) table.replaceWith(next);
                applied.set(el, html);
                return;
            }
            if (applied.get(el) !== html) {
                el.replaceChildren(parseChildren(html));
                applied.set(el, html);
            }
        });
    }

    replay.start = async function start({ speed = 1 } = {}) {
        if (replay.started) throw new Error('already started');
        replay.started = true;
        const data = await (await fetch('gemini-replay.json')).json();
        const root = document.createElement('div');
        root.className = data.root.class;
        root.setAttribute('style', data.root.style);
        root.setAttribute('aria-busy', 'true');
        document.getElementById('answer').appendChild(root);
        replay.root = root;

        const state = { draftId: null };
        const contents = [];
        let complete = false;
        let animation = null;
        let animationDone;
        const animationFinished = new Promise((resolve) => (animationDone = resolve));
        const t0 = performance.now();
        const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const until = (t) => wait(Math.max(0, t / speed - (performance.now() - t0)));

        let finalizeBase = null;
        for (const [i, pass] of data.passes.entries()) {
            if (pass.finalize) {
                if (finalizeBase === null) {
                    await animationFinished;
                    finalizeBase = { at: performance.now(), t: pass.t };
                } else {
                    await wait(Math.max(0, (pass.t - finalizeBase.t) / speed - (performance.now() - finalizeBase.at)));
                    root.classList.remove('animate');
                    root.setAttribute('aria-busy', 'false');
                    log('busy-off');
                }
            } else await until(pass.t);
            complete = pass.complete;
            const fresh = parse(pass.fresh);
            R.adoptOwnSpans(fresh);
            R.renderPass(state, root, fresh, { draftId: pass.draft, finalizeNow: pass.finalize });
            for (const el of root.querySelectorAll('response-element')) if (el.childElementCount > 0) el.appendChild(document.createComment(''));
            pass.components.forEach((html, k) => {
                if (html !== null) contents[k] = html;
            });
            setTimeout(() => renderComponents(root, contents), 5);
            log(`pass ${i}`);
            if (!animation) {
                animation = R.startAnimation(root, () => (complete ? 'COMPLETE' : 'PARTIAL'), () => {
                    log('animation-done');
                    animationDone();
                });
            }
        }
        await wait(20);
        replay.done = true;
        log('done');
    };

    window.__replay = replay;
})();
