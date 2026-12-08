// A port of the streaming markdown renderer of gemini.google.com (module "ponblb",
// as deployed in December 2026), used by gemini-replay.html to replay a recorded
// answer the way Gemini itself writes it into the page. The original is minified;
// each function notes the behaviour that matters to us.
//
// What makes Gemini hard on a translator, all reproduced here:
//   - Every render pass merges a freshly rendered tree into the live one. <div>,
//     <p>, <ul>, <ol> and <li> are merged child by child, and live children past
//     the end of the fresh list are REMOVED — so a translation appended to a <p>
//     is detached on every pass.
//   - Every other element is kept only while it still equals its fresh copy,
//     ignoring the transient pending/animating/first-token classes; otherwise it is
//     REPLACED by the fresh copy. A translation inside a heading makes the heading
//     unequal, so the heading is replaced on every pass.
//   - Text arrives wrapped in <span class="pending"> (display:none); an animation
//     driver reveals the spans frame by frame (pending -> animating, a CSS fade-in)
//     and, once the answer is complete, unwraps them back into plain text.
(function () {
    'use strict';

    const DIFFED = new Set(['div', 'p', 'ul', 'ol', 'li']);
    const TRANSIENT = ['pending', 'animating', 'first-token'];
    const PLACEHOLDER_MARK = '4b52979e-f53a-42a6-9744-627bb293c8e2';
    /** Spans the renderer created to wrap text; only these are unwrapped on finalize. */
    const ownSpans = new WeakSet();

    const isElement = (n) => n.nodeType === Node.ELEMENT_NODE;
    const isPlaceholderTag = (tag) => tag === 'response-element';
    const isDiffed = (el) =>
        DIFFED.has(el.tagName.toLowerCase()) &&
        !el.classList.contains('dynamic-element-wrapper') &&
        !el.classList.contains('math-block');
    const reveal = (el) => {
        el.classList.remove('pending');
        el.classList.add('animating');
    };
    const dropEmptyClass = (el) => {
        if (el.classList.length === 0) el.removeAttribute('class');
    };
    const stableClasses = (el) => [...el.classList].filter((c) => !TRANSIENT.includes(c)).join(' ');

    function attributesEqual(a, b) {
        for (const attr of a.attributes) if (attr.name !== 'class' && b.getAttribute(attr.name) !== attr.value) return false;
        for (const attr of b.attributes) if (attr.name !== 'class' && a.getAttribute(attr.name) !== attr.value) return false;
        return true;
    }

    /** Whether a kept element still renders the same as its fresh copy. */
    function nodeEqual(a, b) {
        if (stableClasses(a) !== stableClasses(b) || !attributesEqual(a, b)) return false;
        for (let c = a, d = b; c && d; c = c.lastChild, d = d.lastChild) {
            if (c.childNodes.length !== d.childNodes.length || (c !== a && c.nodeName !== d.nodeName) || (!c.firstChild && c.nodeValue !== d.nodeValue)) {
                return false;
            }
        }
        for (let i = 0; i < a.childNodes.length; i++) if (!a.childNodes[i].isEqualNode(b.childNodes[i])) return false;
        return !b.querySelector('response-element');
    }

    /** Two text-only leaves with the same text and attributes: no merge needed. */
    function leafEqual(a, b) {
        if (a.tagName !== b.tagName) return false;
        const tag = a.tagName.toLowerCase();
        if (isPlaceholderTag(tag) || a.childElementCount > 0 || b.childElementCount > 0 || a.textContent !== b.textContent) return false;
        if (a.attributes.length !== b.attributes.length) return stableClasses(a) !== stableClasses(b) ? false : attributesEqual(a, b);
        for (const attr of a.attributes) {
            const other = b.getAttributeNode(attr.name);
            if (!other) return false;
            if (attr.name === 'class') {
                if (stableClasses(a) !== stableClasses(b)) return false;
            } else if (attr.value !== other.value) return false;
        }
        return true;
    }

    const placeholdersOf = (el) => (isPlaceholderTag(el.tagName.toLowerCase()) ? [{ created: true, placeholder: el }] : placeholdersUnder(el));
    function placeholdersUnder(el) {
        const out = [];
        for (const child of el.children) out.push(...placeholdersOf(child));
        return out;
    }

    function newSpan(pending = true) {
        const span = document.createElement('span');
        if (pending) span.classList.add('pending');
        ownSpans.add(span);
        return span;
    }

    function splitPlaceholders(text, list, pending) {
        const parts = text.split(PLACEHOLDER_MARK);
        const out = [];
        for (let i = 0; i < parts.length; ++i) {
            if (parts[i]) {
                const span = newSpan(pending);
                span.textContent = parts[i];
                out.push(span);
            }
            if (i < parts.length - 1) {
                const g = list.shift() ?? '';
                if (g) {
                    const span = newSpan(pending);
                    span.textContent = g;
                    out.push(span);
                }
            }
        }
        if (out.length) {
            const last = out[out.length - 1];
            if (last.textContent.includes('[') && !last.textContent.includes(']')) out.pop();
        }
        return out;
    }

    /** Wraps every text node under a diffed container into per-clause spans. */
    function wrapText(node, pending = true) {
        if (node === null) return;
        if (isElement(node)) {
            if (node.tagName.toLowerCase() === 'span' && node.textContent === '\n') {
                node.remove();
                return;
            }
            if (pending) node.classList.add('pending');
            if (!isDiffed(node)) return;
        }
        if (node.nodeType === Node.TEXT_NODE) {
            // Recorded flags: Ea=false, Da="sub-sentence".
            const split = /[,:\.!\?、。，۔]+/gi;
            const media = /\[(image|url).+?([^\]]+)(\]|$)/gi;
            let text = node.textContent ?? '';
            const found = text.match(media);
            let list = [];
            if (found !== null) {
                text = text.replace(media, PLACEHOLDER_MARK);
                list = [...found];
            }
            const seps = text.match(split);
            const parts = text.split(split) || [];
            const frag = document.createDocumentFragment();
            for (let i = 0; i < parts.length; i++) {
                const span = newSpan(pending);
                const part = parts[i];
                if (part.includes(PLACEHOLDER_MARK)) {
                    for (const x of splitPlaceholders(part, list, pending)) frag.appendChild(x);
                    continue;
                }
                span.textContent = `${part}${(seps && seps[i]) ?? ''}`;
                if (span.textContent !== '' && span.textContent !== '\n') frag.appendChild(span);
            }
            node.replaceWith(frag);
        } else {
            for (const child of [...node.childNodes]) wrapText(child, pending);
        }
    }

    const toggleBlockComponent = (live, fresh) =>
        live.classList.toggle('md-has-block-component', fresh.classList.contains('md-has-block-component'));

    /** Merges `fresh` into `live`; returns the component placeholders it touched. */
    function merge(live, fresh) {
        const liveTag = live.tagName.toLowerCase();
        const freshTag = fresh.tagName.toLowerCase();
        const out = [];
        if (isPlaceholderTag(liveTag) && isPlaceholderTag(freshTag)) {
            toggleBlockComponent(live, fresh);
            out.push({ created: false, existing: live, placeholder: fresh });
            return out;
        }
        if (isPlaceholderTag(liveTag)) {
            live.replaceWith(fresh);
            return out;
        }
        if (isPlaceholderTag(freshTag)) {
            live.replaceWith(fresh);
            out.push({ created: true, placeholder: fresh });
            return out;
        }
        if (liveTag !== freshTag) {
            if (!live.classList.contains('pending') || live.classList.contains('animating')) {
                let seen = false;
                if (isDiffed(fresh)) {
                    for (const g of fresh.querySelectorAll('.pending')) {
                        if (g.textContent && live.textContent?.includes(g.textContent)) {
                            seen = true;
                            g.classList.remove('pending');
                        } else reveal(g);
                    }
                }
                seen ? fresh.classList.remove('pending') : reveal(fresh);
            }
            live.replaceWith(fresh);
            out.push(...placeholdersUnder(fresh));
            return out;
        }
        const layout = fresh.getAttribute('data-citation-layout');
        if (layout === null) live.removeAttribute('data-citation-layout');
        else if (live.getAttribute('data-citation-layout') !== layout) live.setAttribute('data-citation-layout', layout);
        if (!isDiffed(live) || !isDiffed(fresh)) {
            if (nodeEqual(live, fresh)) return out;
            if (!live.classList.contains('pending')) fresh.classList.remove('pending');
            live.replaceWith(fresh);
            out.push(...placeholdersUnder(fresh));
            return out;
        }
        toggleBlockComponent(live, fresh);
        if (live.childNodes.length === 0) {
            out.push(...placeholdersUnder(fresh));
            live.append(...fresh.childNodes);
            return out;
        }
        for (const n of [...live.childNodes]) if (n.nodeType === Node.TEXT_NODE) wrapText(n, false);
        const oldKids = [...live.children];
        const newKids = [...fresh.children];
        const max = Math.max(oldKids.length, newKids.length);
        for (let i = 0; i < max; i++) {
            const n = newKids[i];
            const d = oldKids[i];
            if (d) {
                if (n) {
                    if (!leafEqual(n, d)) out.push(...merge(d, n));
                } else d.remove();
            } else {
                out.push(...placeholdersOf(n));
                live.appendChild(n);
            }
        }
        return out;
    }

    /** Drops the transient classes and unwraps the renderer's own spans back into text. */
    function finalize(el) {
        if (TRANSIENT.some((c) => el.classList.contains(c))) {
            el.classList.remove(...TRANSIENT);
            dropEmptyClass(el);
        }
        if (!isDiffed(el)) return;
        let unwrapped = false;
        for (const child of [...el.childNodes]) {
            if (!isElement(child)) continue;
            if (child instanceof HTMLSpanElement && ownSpans.has(child) && child.childElementCount === 0) {
                child.replaceWith(...child.childNodes);
                unwrapped = true;
            } else finalize(child);
        }
        if (!unwrapped) return;
        for (let a = el.firstChild; a; ) {
            const next = a.nextSibling;
            if (a.nodeType === Node.TEXT_NODE && next !== null && next.nodeType === Node.TEXT_NODE) {
                a.textContent = (a.textContent ?? '') + (next.textContent ?? '');
                el.removeChild(next);
            } else a = next;
        }
    }

    /**
     * Spans that came out of a serialized fresh render lost their identity as the
     * renderer's own wrappers; they are the ones with no attribute but the transient
     * class and no element child.
     */
    function adoptOwnSpans(root) {
        for (const span of root.querySelectorAll('span')) {
            if (span.childElementCount > 0) continue;
            if ([...span.attributes].every((a) => a.name === 'class') && [...span.classList].every((c) => TRANSIENT.includes(c))) ownSpans.add(span);
        }
    }

    /**
     * One render pass (the renderer's "update" path): `draftId` changes only when a
     * new answer starts; `finalizeNow` is the renderer's "complete" flag for the pass.
     */
    function renderPass(state, live, fresh, { draftId, finalizeNow }) {
        if (state.draftId !== draftId) {
            if (live.childNodes.length > 0) {
                wrapText(live);
                live.classList.remove('pending');
            }
            state.draftId = draftId;
        }
        const placeholders = merge(live, fresh);
        if (finalizeNow) finalize(live);
        return placeholders;
    }

    /** The "replace" path: used when the answer is rendered without streaming. */
    function replacePass(state, live, fresh) {
        const placeholders = placeholdersUnder(fresh);
        state.draftId = undefined;
        live.replaceChildren(...fresh.children);
        return placeholders;
    }

    /**
     * The reveal animation: frame by frame, the first pending span (and its pending
     * ancestors) become `animating`; a capture-phase animationend listener on the
     * root drops `animating` from whatever finished. When the answer is complete and
     * nothing is pending, everything is finalized. Pacing follows the original.
     */
    function startAnimation(root, completeness, onDone) {
        const durationMatch = root.style.getPropertyValue('--animation-duration').trim().match(/([0-9]+)ms/);
        const duration = durationMatch ? Number(durationMatch[1]) : NaN;
        const settleLimit = Math.max(900, isNaN(duration) ? 0 : duration) * 2;
        const pace = { count: 1, last: performance.now(), avg: 0, pending: 0 };
        const revealed = new Set();
        let lastStep = performance.now();
        let completeSince;
        let stopped = false;
        const onAnimationEnd = (e) => {
            e.target.classList.remove('animating');
            dropEmptyClass(e.target);
        };
        root.addEventListener('animationend', onAnimationEnd, true);
        const done = () => {
            stopped = true;
            root.removeEventListener('animationend', onAnimationEnd, true);
            finalize(root);
            queueMicrotask(onDone);
        };
        const stepDelay = (state) => {
            const pendingCount = root.querySelectorAll('.pending').length;
            if (pendingCount > pace.pending) {
                const now = performance.now();
                pace.count++;
                const gap = Math.min(1000, now - pace.last);
                pace.last = now;
                const avg = ((pace.count - 1) / pace.count) * pace.avg + gap / pace.count;
                pace.avg = avg === 0 ? 3000 : avg;
            }
            pace.pending = pendingCount;
            if (state === 'COMPLETE') pace.avg *= 0.8;
            return (pace.avg + 600) / (pendingCount + 1);
        };
        const pendingChain = () => {
            const out = [];
            for (let el = root.querySelector('.pending'); el; el = el.querySelector('.pending')) out.push(el);
            return out;
        };
        const frame = (ts) => {
            if (stopped) return;
            const state = completeness();
            if (state === 'STOPPED') {
                for (const el of root.querySelectorAll('.pending')) el.remove();
                done();
                return;
            }
            const chain = pendingChain();
            const deepest = chain.length > 0 ? chain[chain.length - 1] : null;
            if (deepest || revealed.size !== 0) {
                if (deepest) completeSince = undefined;
                else if (state === 'COMPLETE') {
                    if (completeSince === undefined) completeSince = ts;
                    const timedOut = ts - completeSince >= settleLimit;
                    if (timedOut || root.querySelector('.animating') === null) {
                        if (timedOut) {
                            for (const el of root.querySelectorAll('.animating')) {
                                el.classList.remove('animating');
                                dropEmptyClass(el);
                            }
                        }
                        done();
                        return;
                    }
                }
                const elapsed = ts - lastStep;
                const delay = stepDelay(state);
                const firstReveal = deepest !== null && revealed.size === 0;
                if (deepest && elapsed > delay * 10) {
                    const batch = [...root.querySelectorAll('.pending')].slice(0, Math.floor(elapsed / delay));
                    for (const el of batch) {
                        reveal(el);
                        revealed.add(el);
                    }
                    lastStep = ts;
                } else if (!(elapsed < delay) || firstReveal) {
                    if (deepest) {
                        if (revealed.size === 0) for (const el of chain) el.classList.add('first-token');
                        for (const el of chain) {
                            reveal(el);
                            revealed.add(el);
                        }
                    }
                    lastStep = ts;
                }
                requestAnimationFrame(frame);
            } else if (state === 'COMPLETE') done();
            else requestAnimationFrame(frame);
        };
        requestAnimationFrame(frame);
        return () => {
            stopped = true;
        };
    }

    window.GeminiRenderer = { renderPass, replacePass, startAnimation, finalize, adoptOwnSpans, merge };
})();
