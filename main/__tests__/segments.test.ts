// @vitest-environment jsdom
//
// Unit tests for main/dom/segments.ts — the logical-paragraph segmentation
// that turns a container's direct children into TranslationUnits (maximal
// runs of inline content) delimited by block-level children and runs of
// >= SEGMENT_BR_SPLIT_MIN consecutive <br>s.
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import {
    segmentParagraph,
    isBlockBoundary,
    isSegmentBoundary,
    isRenderedScript,
} from "@/main/dom/segments";

// jsdom ships no UA rules for <button>, so an unstyled one computes as bare
// text. A browser gives it padding, a border and a background (Chromium:
// `1px 6px`, `outset`, `buttonface`) — and that paint is what makes a default
// button a chip (segments.ts `paintsAsControl`). Mirror it, so that
// `<button>Copy</button>` means here what it means on a page.
beforeAll(() => {
    const ua = document.createElement("style");
    ua.textContent = "button { padding: 1px 6px; border: 2px outset; background-color: buttonface; }";
    document.head.appendChild(ua);
});

beforeEach(() => {
    document.body.innerHTML = "";
});

/** Parse a fragment and return its first element child (connected to body). */
function el(html: string): HTMLElement {
    document.body.innerHTML = html;
    return document.body.firstElementChild as HTMLElement;
}

describe("segmentParagraph — legacy whole-element compatibility", () => {
    it("plain paragraph → single wholeElement unit covering all childNodes", () => {
        const p = el("<p>Hello <b>world</b></p>");
        const scan = segmentParagraph(p);
        expect(scan.units).toHaveLength(1);
        expect(scan.descendChildren).toHaveLength(0);
        const unit = scan.units[0];
        expect(unit.wholeElement).toBe(true);
        expect(unit.translated).toBe(false);
        expect(unit.container).toBe(p);
        expect(unit.nodes).toEqual(Array.from(p.childNodes));
    });

    it("single <br> does not split — still one wholeElement unit", () => {
        const p = el("<p>line one<br>line two</p>");
        const scan = segmentParagraph(p);
        expect(scan.units).toHaveLength(1);
        expect(scan.units[0].wholeElement).toBe(true);
        expect(scan.units[0].nodes).toEqual(Array.from(p.childNodes));
    });

    it("comments stay in the run and do not qualify it by themselves", () => {
        const p = el("<p>text<!-- note --></p>");
        const scan = segmentParagraph(p);
        expect(scan.units).toHaveLength(1);
        expect(scan.units[0].wholeElement).toBe(true);
        const only = el("<p><!-- note --></p>");
        expect(segmentParagraph(only).units).toHaveLength(0);
    });
});

describe("segmentParagraph — block children split units", () => {
    it("div with leading text + <ul> → one unit (text) and descend into ul", () => {
        const div = el("<div>intro text<ul><li>a</li></ul></div>");
        const scan = segmentParagraph(div);
        expect(scan.units).toHaveLength(1);
        expect(scan.units[0].wholeElement).toBe(false);
        expect(scan.units[0].nodes).toEqual([div.firstChild]);
        expect(scan.descendChildren).toEqual([div.querySelector("ul")]);
    });

    it("text runs before and after a block child become two units", () => {
        const div = el("<div>before<p>mid</p>after</div>");
        const scan = segmentParagraph(div);
        expect(scan.units).toHaveLength(2);
        expect(scan.units[0].nodes).toEqual([div.firstChild]);
        expect(scan.units[1].nodes).toEqual([div.lastChild]);
        expect(scan.descendChildren).toEqual([div.querySelector("p")]);
    });

    it("whitespace-only run between blocks is dropped, blocks descend", () => {
        const div = el("<div><ul><li>a</li></ul>   <p>b</p></div>");
        const scan = segmentParagraph(div);
        expect(scan.units).toHaveLength(0);
        expect(scan.descendChildren).toEqual([
            div.querySelector("ul"),
            div.querySelector("p"),
        ]);
    });

    it("inline element wrapping a block descendant acts as a boundary", () => {
        const div = el("<div>text<span><div>inner</div></span></div>");
        const scan = segmentParagraph(div);
        expect(scan.units).toHaveLength(1);
        expect(scan.units[0].nodes).toEqual([div.firstChild]);
        expect(scan.descendChildren).toEqual([div.querySelector("span")]);
    });

    it("inline-only run with >= 2 element nodes becomes ONE unit; blocks still descend", () => {
        const div = el("<div><span>a</span><span>b</span><ul><li>c</li></ul></div>");
        const scan = segmentParagraph(div);
        expect(scan.units).toHaveLength(1);
        expect(scan.units[0].nodes).toEqual(Array.from(div.querySelectorAll("span")));
        expect(scan.descendChildren).toEqual([div.querySelector("ul")]);
    });
});

describe("segmentParagraph — run qualification (text anywhere inside the run)", () => {
    it("a lone inline wrapper is unwrapped: descend instead of making a unit", () => {
        const div = el("<div><span>a b</span></div>");
        const scan = segmentParagraph(div);
        expect(scan.units).toHaveLength(0);
        expect(scan.descendChildren).toEqual([div.querySelector("span")]);
    });

    it("a lone inline wrapper is unwrapped even with surrounding whitespace/comments", () => {
        const div = el("<div>  <span>a b</span><!-- c --> </div>");
        const scan = segmentParagraph(div);
        expect(scan.units).toHaveLength(0);
        expect(scan.descendChildren).toEqual([div.querySelector("span")]);
    });

    it("keeps the whole run — including the whitespace between inline elements", () => {
        const div = el("<div><b>a</b> <i>b</i></div>");
        const scan = segmentParagraph(div);
        expect(scan.units).toHaveLength(1);
        expect(scan.units[0].nodes).toEqual(Array.from(div.childNodes));
        expect(scan.units[0].wholeElement).toBe(true);
    });

    it("text inside excluded tags does not qualify a run", () => {
        const div = el("<div><code>foo()</code><code>bar()</code></div>");
        const scan = segmentParagraph(div);
        expect(scan.units).toHaveLength(0);
        expect(scan.descendChildren).toEqual(Array.from(div.querySelectorAll("code")));
    });

    it("text inside editable elements does not qualify a run", () => {
        // <textarea> rather than contentEditable: jsdom does not implement
        // `isContentEditable`, so only the instanceof branch of isEditable is
        // observable here.
        const div = el("<div><textarea>x</textarea><textarea>y</textarea></div>");
        const scan = segmentParagraph(div);
        expect(scan.units).toHaveLength(0);
        expect(scan.descendChildren).toEqual(Array.from(div.querySelectorAll("textarea")));
    });

    it("a run of inline elements holding no text at all is not a unit", () => {
        const div = el('<div><span> </span><i></i><img src="x"></div>');
        const scan = segmentParagraph(div);
        expect(scan.units).toHaveLength(0);
        expect(scan.descendChildren).toEqual([
            div.querySelector("span"),
            div.querySelector("i"),
            div.querySelector("img"),
        ]);
    });

    it("qualifies on text nested deeper inside the run's inline elements", () => {
        const div = el("<div><span><b>deep</b></span><span><i>text</i></span></div>");
        const scan = segmentParagraph(div);
        expect(scan.units).toHaveLength(1);
        expect(scan.units[0].nodes).toEqual(Array.from(div.childNodes));
    });

    it("merges a run of branching but all-inline, all-text elements", () => {
        const div = el("<div><a><span>a</span><span>b</span></a><a>c<span>d</span></a></div>");
        const scan = segmentParagraph(div);
        expect(scan.units).toHaveLength(1);
        expect(scan.units[0].nodes).toEqual(Array.from(div.childNodes));
    });

    it("does NOT merge a run holding an element with a nested block", () => {
        const div = el("<div><span>lead </span><a><span>a</span><div>b</div></a></div>");
        const scan = segmentParagraph(div);
        expect(scan.units).toHaveLength(0);
        expect(scan.descendChildren).toEqual([
            div.querySelector("span"),
            div.querySelector("a"),
        ]);
    });

    // Merge by default: anything left in a run flows on the same lines, so an
    // element the old whitelist did not foresee must not cut the sentence. Each
    // shape below used to veto the merge and split the run per inline child.
    it("merges a run holding an inline-block element without chrome", () => {
        const div = el(
            '<div><span>lead </span><span style="display:inline-block">wrapped</span></div>'
        );
        const scan = segmentParagraph(div);
        expect(scan.units).toHaveLength(1);
        expect(scan.units[0].nodes).toEqual(Array.from(div.childNodes));
        expect(scan.descendChildren).toEqual([]);
    });

    it("an <img> between two spans sits in the sentence, it does not veto", () => {
        const div = el('<div><span>Hello </span><img src="x"><span>world</span></div>');
        const scan = segmentParagraph(div);
        expect(scan.units).toHaveLength(1);
        expect(scan.units[0].nodes).toEqual(Array.from(div.childNodes));
    });

    it("merges a sentence threaded through inline <code> (Gemini)", () => {
        // Every piece of prose in its own <span>, file names in <code>, no
        // direct text node at all — the whitelist cut this into eight units.
        const p = el(
            "<p><b>Code Implementation:</b><span> Modified </span><code>codes/pipeline.py</code>" +
            "<span> (prompt appending &amp; early tool access), </span><span> </span>" +
            "<code>codes/utils/tools.py</code><span> (exact/alias matching),</span><span> and </span>" +
            "<code>codes/inference.py</code><span> (toggle flag),</span><span> while keeping </span>" +
            "<code>codes/evaluation.py</code><span> completely unchanged.</span></p>"
        );
        const scan = segmentParagraph(p);
        expect(scan.units).toHaveLength(1);
        expect(scan.units[0].wholeElement).toBe(true);
        expect(scan.units[0].nodes).toEqual(Array.from(p.childNodes));
        expect(scan.descendChildren).toEqual([]);
    });

    it("one text element next to an opaque atom is a sentence, not an unwrap", () => {
        // `<code>` counts as content: "Use " must not be translated on its own.
        const p = el("<p><span>Use </span><code>npm</code></p>");
        const scan = segmentParagraph(p);
        expect(scan.units).toHaveLength(1);
        expect(scan.units[0].nodes).toEqual(Array.from(p.childNodes));
    });

    it("merges spans whose text sits in a display:contents child (ChatGPT)", () => {
        const p = el(
            '<p><span><strong style="display:contents">Flutter</strong></span>' +
            '<span> is a UI framework.</span></p>'
        );
        const scan = segmentParagraph(p);
        expect(scan.units).toHaveLength(1);
        expect(scan.descendChildren).toEqual([]);
    });

    it("an empty shell between run elements does not disqualify the merge", () => {
        const div = el("<div><span>Hello </span><i></i><span>world</span></div>");
        const scan = segmentParagraph(div);
        expect(scan.units).toHaveLength(1);
        expect(scan.units[0].nodes).toEqual(Array.from(div.childNodes));
    });

    it("merges a sentence threaded through citation scaffolding", () => {
        // The shape Gemini renders: an empty marker opening the cited range, an
        // empty footnote slot nested in each text span, and a block-bearing
        // source chip closing the paragraph. No direct text node is non-blank.
        const p = el(
            '<p><span class="c"></span><b><span class="c">Supabase</span></b>' +
            '<span class="c"> is built on </span><b><span class="c">PostgreSQL</span></b>' +
            '<span class="c">.<x-note><sup style="display:inline-flex"><!----></sup></x-note></span>' +
            ' <span class="c">Second sentence.<x-note><sup style="display:inline-flex"></sup></x-note></span>' +
            "</p>"
        );
        // Appended through the DOM: the HTML parser would close the <p> at a
        // nested <div>.
        const chips = document.createElement("x-chips");
        p.appendChild(chips);
        // The chip as Gemini actually styles it: the block-tagged <div> is an
        // `inline-flex` atomic box with no chrome of its own, the chrome sits
        // on the <button> inside. A fixture without that CSS (a plain block
        // <div>) is what let this regress unnoticed once atomic boxes started
        // being rejected by the boundary walk — kept as the second shape.
        for (const chip of [
            '   <x-chip><div style="display:inline-flex">' +
                '<button style="display:flex;padding:2px 6px;background-color:#171717">' +
                '<div style="display:flex"><span style="display:block">Dataiku</span></div>' +
                "</button></div></x-chip>",
            "<div><button>B12.io</button></div>",
        ]) {
            chips.innerHTML = chip;
            const scan = segmentParagraph(p);
            expect(scan.units, chip).toHaveLength(1);
            expect(scan.units[0].nodes, chip).toEqual(Array.from(p.childNodes).filter(n => n !== chips));
            expect(scan.descendChildren, chip).toEqual([chips]);
        }
    });

    it("an empty shell does not count toward the two content elements", () => {
        // One text-bearing element plus scaffolding is still criterion 2's
        // unwrap: the container stays tight and the cache key unchanged.
        const div = el("<div><span></span><span>text</span></div>");
        const scan = segmentParagraph(div);
        expect(scan.units).toHaveLength(0);
        expect(scan.descendChildren).toEqual(Array.from(div.querySelectorAll("span")));
    });

    it("an element holding only a <br> or an excluded tag is content, not a veto", () => {
        for (const inner of ["<br>", '<img src="x">', "<code>x</code>"]) {
            const div = el(`<div><span>Hello </span><i>${inner}</i><span>world</span></div>`);
            const scan = segmentParagraph(div);
            expect(scan.units, inner).toHaveLength(1);
            expect(scan.units[0].nodes, inner).toEqual(Array.from(div.childNodes));
        }
    });

    it("a display:none element neither counts nor vetoes", () => {
        // Collapsed menu: every item hidden → nothing to merge, each descended.
        const menu = el(
            '<div><span style="display:none">Donate</span><span style="display:none">Log in</span></div>'
        );
        expect(segmentParagraph(menu).units).toHaveLength(0);
        expect(segmentParagraph(menu).descendChildren).toEqual(Array.from(menu.children));
        // One visible message among hidden alternatives: still a lone element.
        const flash = el(
            '<div><span>Signed in elsewhere.</span><span style="display:none">Signed out.</span></div>'
        );
        expect(segmentParagraph(flash).units).toHaveLength(0);
        // Inside a visible sentence it rides along, it does not cut.
        const p = el(
            '<p><span>Hello </span><span style="display:none">hidden</span><span>world</span></p>'
        );
        expect(segmentParagraph(p).units).toHaveLength(1);
        expect(segmentParagraph(p).units[0].nodes).toEqual(Array.from(p.childNodes));
    });

    it("a hidden element counts once the page shows it — `none` is never cached", () => {
        // Gemini's streamed paragraph: the bold lead word visible, the rest of
        // the sentence already there in hidden spans that fade in IN PLACE.
        const p = el(
            '<p><b>Hash tables</b><span style="display:none"> map keys to values</span>' +
            '<span style="display:none"> through a hash function.</span></p>'
        );
        expect(segmentParagraph(p).units).toHaveLength(0);
        for (const span of p.querySelectorAll("span")) (span as HTMLElement).style.display = "";
        const scan = segmentParagraph(p);
        expect(scan.units).toHaveLength(1);
        expect(scan.units[0].nodes).toEqual(Array.from(p.childNodes));
    });

    it("reports the children split off an inline run apart from the block children", () => {
        const div = el(
            '<div><b>Lead</b><span style="display:none">hidden</span>' +
            '<p>A block of its own.</p><span>Lone wrapper</span></div>'
        );
        const scan = segmentParagraph(div);
        const [b, hidden, block, lone] = Array.from(div.children) as HTMLElement[];
        expect(scan.descendChildren).toEqual([b, hidden, block, lone]);
        // Criterion 4 (the first run) and criterion 2 (the lone wrapper) are
        // provisional; the block boundary is not.
        expect(scan.runChildren).toEqual([b, hidden, lone]);
    });

    it("an inline-block <li> row is a row of items; an inline <li> row is text", () => {
        // Breadcrumbs / footer link rows: inline-block items with no chrome.
        const crumbs = el(
            '<ol><li style="display:inline-block"><a>Home</a></li>' +
            '<li style="display:inline-block"><a>Get started</a></li></ol>'
        );
        expect(segmentParagraph(crumbs).units).toHaveLength(0);
        expect(segmentParagraph(crumbs).descendChildren).toEqual(Array.from(crumbs.children));
        // Behind an inline wrapper too — the walker asks the same predicate.
        const wrap = el('<span><li style="display:inline-block">Home</li></span>');
        expect(isSegmentBoundary(wrap)).toBe(true);
        // `display:inline` items flow as text (Wikipedia's navbox lists): one
        // unit, exactly as before.
        const hlist = el('<ul><li style="display:inline">AMP</li><li style="display:inline">Angular</li></ul>');
        expect(segmentParagraph(hlist).units).toHaveLength(1);
    });

    it("content without readable text never makes a unit on its own", () => {
        // Two opaque atoms, or an atom next to a shell: nothing to translate.
        for (const html of [
            '<div><img src="x"><code>x</code></div>',
            "<div><code>a()</code><i></i></div>",
        ]) {
            expect(segmentParagraph(el(html)).units, html).toHaveLength(0);
        }
    });

    it("comments between run elements do not disqualify the merge", () => {
        const div = el("<div><span>Hello </span><!-- react --><span>world</span></div>");
        const scan = segmentParagraph(div);
        expect(scan.units).toHaveLength(1);
        expect(scan.units[0].nodes).toEqual(Array.from(div.childNodes));
    });

    it("a direct text node still carries the whole run, however rich its elements", () => {
        // Criterion 1 is untouched by the merge gate: this is one sentence, and
        // its serialization (and cache key) must stay byte-identical.
        const p = el("<p>Use <a>the <b>new</b> API</a> now</p>");
        const scan = segmentParagraph(p);
        expect(scan.units).toHaveLength(1);
        expect(scan.units[0].wholeElement).toBe(true);
        expect(scan.descendChildren).toHaveLength(0);
    });

    it("a highlight-wrapped unit stays one translated unit and is not descended into", () => {
        // What the DOM looks like after DOUBLE + sentence wrapping: the original
        // text nodes are emptied and their content lives in <duo-span>s.
        const div = el(
            '<div><duo-span duo-sequence="0">Hello world.</duo-span>' +
            '<span class="duo-divide">&nbsp;</span>' +
            '<span class="duo-translation">你好世界。</span></div>'
        );
        div.insertBefore(document.createTextNode(""), div.firstChild);
        const scan = segmentParagraph(div);
        expect(scan.units).toHaveLength(1);
        expect(scan.units[0].translated).toBe(true);
        expect(scan.descendChildren).toHaveLength(0);
    });

    it("stays one translated unit when the duo-spans sit inside an inline child", () => {
        // Wrapping happens at each text node's own parent, so a paragraph like
        // `<div><b>One. Two.</b></div>` ends up with its spans nested in the <b>
        // — the lone-wrapper unwrap must not descend into it either.
        const div = el(
            '<div><b><duo-span duo-sequence="0">One.</duo-span>' +
            '<duo-span duo-sequence="1">Two.</duo-span></b>' +
            '<br class="duo-divide"><span class="duo-translation">一。二。</span></div>'
        );
        const scan = segmentParagraph(div);
        expect(scan.units).toHaveLength(1);
        expect(scan.units[0].translated).toBe(true);
        expect(scan.units[0].nodes).toEqual([div.querySelector("b")]);
        expect(scan.descendChildren).toHaveLength(0);
    });

    it("CSS-blockified spans are still separate units, never merged into one run", () => {
        const div = el(
            '<div><span style="display:block">a</span><span style="display:block">b</span></div>'
        );
        const scan = segmentParagraph(div);
        expect(scan.units).toHaveLength(0);
        expect(scan.descendChildren).toEqual(Array.from(div.querySelectorAll("span")));
    });
});

describe("segmentParagraph — <br> runs", () => {
    it("two consecutive <br>s split; the brs belong to no unit", () => {
        const div = el("<div>first para<br><br>second para</div>");
        const scan = segmentParagraph(div);
        expect(scan.units).toHaveLength(2);
        expect(scan.units[0].wholeElement).toBe(false);
        expect(scan.units[0].nodes).toEqual([div.firstChild]);
        expect(scan.units[1].nodes).toEqual([div.lastChild]);
        for (const unit of scan.units) {
            for (const node of unit.nodes) {
                expect(node.nodeName).not.toBe("BR");
            }
        }
        expect(scan.descendChildren).toHaveLength(0);
    });

    it("whitespace between the two <br>s still splits", () => {
        const div = el("<div>first<br> <br>second</div>");
        const scan = segmentParagraph(div);
        expect(scan.units).toHaveLength(2);
        expect(scan.units[0].nodes).toEqual([div.firstChild]);
        expect(scan.units[1].nodes).toEqual([div.lastChild]);
    });

    it("a single <br> between texts stays inside the unit", () => {
        const div = el("<div>first<br>still first<br><br>second</div>");
        const scan = segmentParagraph(div);
        expect(scan.units).toHaveLength(2);
        // First unit keeps its inner soft-break <br>.
        expect(scan.units[0].nodes.map((n) => n.nodeName)).toEqual(["#text", "BR", "#text"]);
        expect(scan.units[1].nodes).toEqual([div.lastChild]);
    });
});

describe("segmentParagraph — our own duo nodes on rescan", () => {
    it("a unit followed by .duo-divide + .duo-translation is reported translated, markers excluded", () => {
        const div = el(
            '<div>hello world<br class="duo-divide"><span class="duo-translation">你好世界</span></div>'
        );
        const scan = segmentParagraph(div);
        expect(scan.units).toHaveLength(1);
        const unit = scan.units[0];
        expect(unit.translated).toBe(true);
        expect(unit.wholeElement).toBe(false);
        expect(unit.nodes).toEqual([div.firstChild]);
    });

    it("mixed container: only the translated unit is flagged", () => {
        const div = el(
            '<div>one<br class="duo-divide"><span class="duo-translation">一</span><br><br>two</div>'
        );
        const scan = segmentParagraph(div);
        expect(scan.units).toHaveLength(2);
        expect(scan.units[0].translated).toBe(true);
        expect(scan.units[1].translated).toBe(false);
    });

    it("a container whose only unit is translated has nothing left to do", () => {
        const div = el(
            '<div>one<br class="duo-divide"><span class="duo-translation">一</span></div>'
        );
        const scan = segmentParagraph(div);
        expect(scan.units).toHaveLength(1);
        expect(scan.units[0].translated).toBe(true);
    });
});

describe("segmentParagraph — the translating indicator is invisible", () => {
    // A <duo-loading> marker is inserted next to the unit it belongs to WHILE
    // that unit is being translated, so a re-scan during the request must land
    // on exactly the same segmentation it would have without one — including
    // the whole-element path, which is what keeps the translation-cache key of
    // a plain paragraph stable.
    it("does not split a run, join a unit or cost the whole-element path", () => {
        const p = el("<p>Hello <b>world</b><duo-loading></duo-loading></p>");
        const scan = segmentParagraph(p);
        expect(scan.units).toHaveLength(1);
        expect(scan.units[0].wholeElement).toBe(true);
        expect(scan.units[0].nodes.some((n) => (n as HTMLElement).tagName === "DUO-LOADING")).toBe(false);
        expect(scan.descendChildren).toHaveLength(0);
    });

    it("mid-container marker does not cut the run in two", () => {
        const div = el("<div>one <duo-loading></duo-loading>two</div>");
        const scan = segmentParagraph(div);
        expect(scan.units).toHaveLength(1);
        expect(scan.units[0].nodes).toHaveLength(2);
    });

    it("a marker alone is not a unit and is not descended into", () => {
        const div = el("<div><duo-loading><span>x</span></duo-loading></div>");
        const scan = segmentParagraph(div);
        expect(scan.units).toHaveLength(0);
        expect(scan.descendChildren).toHaveLength(0);
    });
});

describe("isBlockBoundary — computed style first, static tag set fallback", () => {
    it("uses computed display for connected elements (CSS overrides tags)", () => {
        const inlineDiv = el('<div style="display:inline">x</div>');
        expect(isBlockBoundary(inlineDiv)).toBe(false);
        const blockSpan = el('<span style="display:block">x</span>');
        expect(isBlockBoundary(blockSpan)).toBe(true);
    });

    it("falls back to the static tag set for detached elements", () => {
        expect(isBlockBoundary(document.createElement("div"))).toBe(true);
        expect(isBlockBoundary(document.createElement("li"))).toBe(true);
        expect(isBlockBoundary(document.createElement("span"))).toBe(false);
        expect(isBlockBoundary(document.createElement("b"))).toBe(false);
    });

    // display:contents generates no box at all, so the element itself is
    // neither block nor inline — what renders is its children.
    it("display:contents defers to what its children render as", () => {
        expect(isBlockBoundary(el('<div style="display:contents"><p>x</p></div>'))).toBe(true);
        expect(isBlockBoundary(el('<span style="display:contents">text only</span>'))).toBe(false);
        expect(isBlockBoundary(el('<span style="display:contents"><b>inline</b></span>'))).toBe(false);
        // CSS-blockified child: the tag set could never see this one.
        expect(
            isBlockBoundary(el('<span style="display:contents"><span style="display:block">x</span></span>'))
        ).toBe(true);
        // Chained transparent wrappers resolve through to the real box.
        expect(
            isBlockBoundary(el('<div style="display:contents"><div style="display:contents"><p>x</p></div></div>'))
        ).toBe(true);
        // Children that render nothing are not boxes either.
        expect(
            isBlockBoundary(el('<span style="display:contents"><div style="display:none">x</div></span>'))
        ).toBe(false);
    });

    it("CSS-inlined div inside a text container does not split the run", () => {
        const div = el('<div>before <div style="display:inline">chip</div> after</div>');
        const scan = segmentParagraph(div);
        expect(scan.units).toHaveLength(1);
        expect(scan.units[0].wholeElement).toBe(true);
    });

    it("CSS-blockified span splits the run", () => {
        const div = el('<div>before<span style="display:block">block</span>after</div>');
        const scan = segmentParagraph(div);
        expect(scan.units).toHaveLength(2);
        expect(scan.descendChildren).toEqual([div.querySelector("span")]);
    });
});

describe("isSegmentBoundary — tag-level probe gated by a computed-style recheck", () => {
    it("is true for an element that is itself a block box", () => {
        expect(isSegmentBoundary(el("<p>x</p>"))).toBe(true);
        expect(isSegmentBoundary(el('<span style="display:block">x</span>'))).toBe(true);
    });

    it("is false for a plain inline element with no block-tagged descendant", () => {
        expect(isSegmentBoundary(el("<span>x <b>y</b></span>"))).toBe(false);
    });

    it("is true for an inline element wrapping a real block descendant", () => {
        expect(isSegmentBoundary(el("<span>x <div>block</div></span>"))).toBe(true);
    });

    it("is FALSE when every block-tagged descendant is CSS-inlined", () => {
        // The tag-level probe hits the inner <div>, but it renders inline, so
        // the span is inline content — splitting here would cut a sentence.
        const span = el('<span>x <div style="display:inline">chip</div> y</span>');
        expect(isSegmentBoundary(span)).toBe(false);
    });

    it("checks every candidate, not a capped sample", () => {
        const chips = Array.from({ length: 12 }, () => '<div style="display:inline">c</div>').join("");
        const span = el(`<span>${chips}<p>real block</p></span>`);
        expect(isSegmentBoundary(span)).toBe(true);
    });

    it("ignores block descendants inside non-rendering / opaque subtrees", () => {
        const span = el("<span>x</span>");
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        const inner = document.createElement("div");
        inner.textContent = "in svg";
        svg.appendChild(inner);
        span.appendChild(svg);
        expect(span.querySelector("div")).toBe(inner); // the tag probe does hit it
        expect(isSegmentBoundary(span)).toBe(false);
    });

    it("falls back to the static tag set for detached elements", () => {
        const span = document.createElement("span");
        span.appendChild(document.createElement("div"));
        expect(isSegmentBoundary(span)).toBe(true);
        expect(isSegmentBoundary(document.createElement("span"))).toBe(false);
    });

    it("a transparent display:contents wrapper splits the run like its children do", () => {
        const div = el(
            '<div>intro <span style="display:contents"><span style="display:block">Block</span></span> tail</div>'
        );
        const scan = segmentParagraph(div);
        expect(scan.units).toHaveLength(2);
        expect(scan.descendChildren).toEqual([div.querySelector("span")]);
    });

    it("a transparent display:contents wrapper of inline content stays in the run", () => {
        const div = el('<div>intro <span style="display:contents"><b>mid</b></span> tail</div>');
        const scan = segmentParagraph(div);
        expect(scan.units).toHaveLength(1);
        expect(scan.units[0].wholeElement).toBe(true);
        expect(scan.descendChildren).toHaveLength(0);
    });

    it("a run is not split by an inline wrapper whose blocks are all CSS-inlined", () => {
        const div = el(
            '<div>before <span>mid <div style="display:inline">chip</div></span> after</div>'
        );
        const scan = segmentParagraph(div);
        expect(scan.units).toHaveLength(1);
        expect(scan.descendChildren).toHaveLength(0);
    });

    it("ignores blocks contained inside an atomic inline-level box", () => {
        // Google Search's inline math: <span><div inline-block><img absolute>.
        // The absolutely positioned <img> is blockified to display:block, but it
        // is laid out inside the inline-block's own rectangle — it cannot break
        // the line the wrapper is on. The tag probe does hit the <div>.
        const span = el(
            '<span><span><div style="display:inline-block">' +
            '<img style="position:absolute;display:block"><div>∇</div></div></span></span>'
        );
        expect(span.querySelector("div")).not.toBeNull();
        expect(isSegmentBoundary(span)).toBe(false);
        // Pinned end to end: the formula wrapper stays in the sentence.
        const p = el(
            '<p>the gradient (written as <span><div style="display:inline-block">' +
            '<img style="position:absolute;display:block"></div></span>) is a vector.</p>'
        );
        const scan = segmentParagraph(p);
        expect(scan.units).toHaveLength(1);
        expect(scan.units[0].wholeElement).toBe(true);
        expect(scan.descendChildren).toHaveLength(0);
    });

    it("a real block AFTER an atomic inline box is still found", () => {
        // The reject must be scoped to the atomic box's subtree, not end the walk.
        const span = el(
            '<span><div style="display:inline-block"><div>in box</div></div><div>real block</div></span>'
        );
        expect(isSegmentBoundary(span)).toBe(true);
    });

    it("an inline wrapper around a labelled widget is a boundary", () => {
        // A widget is a boundary wherever it sits; the transparent wrapper must
        // be descended into, or it vetoes the run's merge (Gemini's
        // <sources-carousel-inline> around the source chip).
        const chip = el(
            '<span><span><div style="display:inline-flex">' +
            '<button style="display:flex;padding:2px 6px">Dataiku</button></div></span></span>'
        );
        expect(isSegmentBoundary(chip)).toBe(true);
        // No block-tagged descendant at all: the probe has to hit the control.
        expect(isSegmentBoundary(el("<span><button>Copy</button></span>"))).toBe(true);
        expect(isSegmentBoundary(
            el('<span><span role="button" style="display:inline-block">Copy</span></span>')
        )).toBe(true);
    });

    it("an inline wrapper around a control that is not a labelled widget stays inline", () => {
        // Text-free control: an icon button has nothing of its own to carry.
        expect(isSegmentBoundary(el('<span><button aria-label="close"></button></span>'))).toBe(false);
        // An inline `role="button"` is a link styled as text, not an atomic box.
        expect(isSegmentBoundary(el('<span><a role="button">read more</a></span>'))).toBe(false);
        // Excluded content stays opaque even when it holds a control.
        expect(isSegmentBoundary(el("<span><code style=\"display:inline-block\"><button>x</button></code></span>"))).toBe(false);
        // A <button> with every bit of chrome reset renders as text — Gemini's
        // inline glossary term, two inline custom elements deep.
        expect(isSegmentBoundary(el(
            "<response-element><expansion-link>" +
            '<button style="padding:0;border:0;background:none">ACID</button>' +
            "</expansion-link></response-element>"
        ))).toBe(false);
    });

    it("falls back to the tag list for a detached wrapper around a button", () => {
        const span = document.createElement("span");
        const button = document.createElement("button");
        button.textContent = "Copy";
        span.appendChild(button);
        expect(isSegmentBoundary(span)).toBe(true);
        const link = document.createElement("span");
        link.innerHTML = '<a role="button">read more</a>';
        expect(isSegmentBoundary(link)).toBe(false);
    });
});

describe("atomic inline-level elements are boundaries", () => {
    // A <button> renders as an atomic box carrying a label that has nothing to
    // do with the surrounding sentence. Merging it into the run makes it share
    // the paragraph's fate: it is never translated on its own, and in DOUBLE it
    // gets cloned into the translation (duplicate id, inert copy).
    it("a trailing button leaves the run and becomes its own container", () => {
        const p = el("<p>This paragraph has an action.<button>Copy</button></p>");
        const scan = segmentParagraph(p);
        expect(scan.descendChildren).toEqual([p.querySelector("button")]);
        expect(scan.units).toHaveLength(1);
        expect(scan.units[0].nodes).toEqual([p.firstChild]);
    });

    it("a detached button is still atomic — the tag list carries it", () => {
        // No computed style available, so the display allowlist cannot answer.
        const detached = document.createElement("button");
        detached.textContent = "Copy";
        expect(isSegmentBoundary(detached)).toBe(true);
    });

    it("splits the sentence when the button sits mid-run — the accepted cost", () => {
        // Documented trade-off, not an oversight: distinguishing "trailing" from
        // "mid-sentence" was evaluated and rejected as not worth the machinery.
        // Inline links are <a> (display:inline) and are unaffected; so is a
        // <button> styled as text (below) — this one carries the UA's chrome.
        const p = el("<p>Click <button>here</button> to continue.</p>");
        const scan = segmentParagraph(p);
        expect(scan.descendChildren).toEqual([p.querySelector("button")]);
        expect(scan.units).toHaveLength(2);
    });

    it("an inline-block that paints no box of its own is sentence text, not a chip", () => {
        // testflight.apple.com: `<span class="nowrap">` is inline-block +
        // white-space:nowrap, used purely to keep a product name on one line.
        // Five of them cut one <p> into eleven units. No padding, border,
        // background or shadow → it is indistinguishable from inline text.
        const p = el(
            '<p>使用 <span style="display:inline-block;white-space:nowrap">TestFlight App</span> 帮助开发者测试 ' +
            '<span style="display:inline-block">Apple TV</span>、' +
            '<span style="display:inline-flex">Apple Watch</span> 和 iMessage。</p>'
        );
        const scan = segmentParagraph(p);
        expect(scan.descendChildren).toEqual([]);
        expect(scan.units).toHaveLength(1);
        expect(scan.units[0].wholeElement).toBe(true);
    });

    it("an inline-block with box chrome is a chip and leaves the run", () => {
        // Each kind of chrome on its own is enough: padding, a drawn border, a
        // background color, a background image, a shadow.
        const chromes = [
            "padding:2px 8px",
            "border:1px solid red",
            "background-color:#eee",
            "background-image:linear-gradient(red, blue)",
            "box-shadow:0 0 2px black",
        ];
        for (const chrome of chromes) {
            const p = el(`<p>Status: <span style="display:inline-block;${chrome}">beta</span> today.</p>`);
            const scan = segmentParagraph(p);
            expect(scan.descendChildren, chrome).toEqual([p.querySelector("span")]);
            expect(scan.units, chrome).toHaveLength(2);
        }
        // A border declared with style `none` draws nothing.
        const none = el('<p>a <span style="display:inline-block;border:1px none red">b</span> c</p>');
        expect(segmentParagraph(none).units).toHaveLength(1);
    });

    it("role=button is a chip even with every bit of chrome reset", () => {
        // A declaration by the author, not a guess from paint.
        const p = el('<p>Click <span role="button" style="display:inline-block">here</span> now.</p>');
        const scan = segmentParagraph(p);
        expect(scan.descendChildren).toEqual([p.querySelector("span")]);
        expect(scan.units).toHaveLength(2);
    });

    it("a <button> with every bit of chrome reset is sentence text", () => {
        // Judged by its paint like any inline-block: reset to text, it renders
        // as text. (A default one carries the UA's chrome — the tests above.)
        const p = el('<p>Click <button style="padding:0;border:none;background:none">there</button> now.</p>');
        const scan = segmentParagraph(p);
        expect(scan.descendChildren).toEqual([]);
        expect(scan.units).toHaveLength(1);
        expect(scan.units[0].wholeElement).toBe(true);
    });

    it("Gemini's inline glossary terms stay inside the sentence", () => {
        // The real shape and computed style: each term is an inline-block
        // <button class="ec-anchor"> with no padding, border or background —
        // an underlined word plus an inline-block "?" cue — two inline custom
        // elements deep. Taking the tag for the verdict cut this <p> into five
        // units: three sentence fragments and the two terms.
        const term = (word: string) =>
            '<response-element class="no-md"><!----><expansion-link><button type="button" class="ec-anchor" ' +
            'style="display:inline-block;padding:0;border:0;background:none">' +
            `<span class="ec-anchor-text" style="text-decoration:underline">${word}</span>` +
            '<sup class="ec-cue" style="display:inline-block">?</sup>' +
            "</button><!----></expansion-link><!----></response-element>";
        const p = el(
            "<p><b>ACID Compliance &amp; Concurrency:</b> Postgres guarantees data integrity through full " +
            term("ACID") + " compliance. It uses " + term("MVCC") +
            " so heavy read traffic rarely slows down writes.</p>"
        );
        const scan = segmentParagraph(p);
        expect(scan.descendChildren).toEqual([]);
        expect(scan.units).toHaveLength(1);
        expect(scan.units[0].wholeElement).toBe(true);
    });

    it("a bare atomic box around a styled-as-text <button> is not a chip either", () => {
        // The control inside makes a box a widget only when it paints as one.
        const p = el(
            '<p>See <span style="display:inline-flex">' +
            '<button style="padding:0;border:0;background:none">term</button></span> here.</p>'
        );
        const scan = segmentParagraph(p);
        expect(scan.descendChildren).toEqual([]);
        expect(scan.units).toHaveLength(1);
    });

    it("an atomic box holding a control is a chip even when the chrome is on the control", () => {
        // Gemini's source chip: a bare inline-flex <div> around a styled <button>.
        const p = el(
            '<p>Source: <span style="display:inline-flex">' +
            '<button style="display:flex;padding:2px 6px">Dataiku</button></span> today.</p>'
        );
        const scan = segmentParagraph(p);
        expect(scan.descendChildren).toEqual([p.querySelector("span")]);
        expect(scan.units).toHaveLength(2);
    });

    it("a text-free inline-block icon stays in the run", () => {
        // The `hasTranslatableText` term of the predicate. Icon components are
        // everywhere mid-sentence; pulling one out would cut the sentence in
        // half for no gain — it has nothing to translate.
        const p = el('<p>Press the <i style="display:inline-block"></i> button.</p>');
        const scan = segmentParagraph(p);
        expect(scan.descendChildren).toEqual([]);
        expect(scan.units).toHaveLength(1);
        expect(scan.units[0].wholeElement).toBe(true);
    });

    it("an excluded tag stays in the run even when it is an atomic box", () => {
        const p = el('<p>Run <code style="display:inline-block">npm i</code> first.</p>');
        expect(segmentParagraph(p).descendChildren).toEqual([]);
        expect(segmentParagraph(p).units).toHaveLength(1);
    });

    it("editable controls stay in the run — the scan skips them anyway", () => {
        // An enabled <select>/<textarea> is never translated (markParagraphElement
        // bails on isEditable), so making it a boundary would only remove its
        // text from the sentence without gaining anything.
        expect(segmentParagraph(el("<p>Type <textarea>draft</textarea> here.</p>")).descendChildren).toEqual([]);
        expect(segmentParagraph(el("<p>Pick <select><option>one</option></select> now.</p>")).descendChildren).toEqual([]);
    });

    it("display:contents and display:none wrappers are not atomic", () => {
        // `display:contents` generates no box of its own — isBlockBoundary
        // already answers for what its children render as. `display:none` is a
        // collapsed region, not an atomic box.
        const p = el(
            '<p>a <span style="display:contents">b</span> c ' +
            '<span style="display:none">hidden</span> d</p>'
        );
        const scan = segmentParagraph(p);
        expect(scan.descendChildren).toEqual([]);
        expect(scan.units).toHaveLength(1);
    });

    it("isSegmentBoundary is the single predicate that answers for atomics", () => {
        const p = el('<p><button>Copy</button><i style="display:inline-block"></i><a href="#">link</a></p>');
        expect(isSegmentBoundary(p.querySelector("button")!)).toBe(true);
        expect(isSegmentBoundary(p.querySelector("i")!)).toBe(false);
        expect(isSegmentBoundary(p.querySelector("a")!)).toBe(false);
    });
});

describe("a <script> a widget renders into is descended into", () => {
    // OpenWeb (Spot.IM) mounts its whole comment widget inside the loader's own
    // <script data-spotim-module>, made visible with display:contents. The HTML
    // parser keeps script content as raw text, so the shape can only be built
    // through the DOM — exactly how the widget builds it.
    function widgetScript(display: string | null, child: string): HTMLScriptElement {
        const script = document.createElement("script");
        if (display) script.style.display = display;
        const inner = document.createElement("div");
        inner.innerHTML = child;
        while (inner.firstChild) script.appendChild(inner.firstChild);
        return script;
    }

    it("is rendered only with element children and a display other than none", () => {
        const container = el("<div></div>");
        const rendered = widgetScript("contents", "<div>Comment</div>");
        const hidden = widgetScript(null, "<div>Comment</div>");
        const plain = document.createElement("script");
        plain.textContent = "var x = 1;";
        plain.style.display = "contents";
        container.append(rendered, hidden, plain);
        expect(isRenderedScript(rendered)).toBe(true);
        // UA default for <script> is display:none.
        expect(isRenderedScript(hidden)).toBe(false);
        expect(isRenderedScript(plain)).toBe(false);
        // Detached: no computed style, conservative answer.
        expect(isRenderedScript(widgetScript("contents", "<div>x</div>"))).toBe(false);
    });

    it("sees the widget's display rule even after the script was classified while hidden", () => {
        // The real page order: the first scan segments the parent while the
        // script is still empty and display:none, caching that answer; the
        // widget's stylesheet and DOM arrive later.
        const container = el("<div></div>");
        const script = document.createElement("script");
        container.appendChild(script);
        segmentParagraph(container);
        expect(isBlockBoundary(script)).toBe(false);
        script.appendChild(document.createElement("div")).textContent = "Comment";
        script.style.display = "contents";
        expect(isRenderedScript(script)).toBe(true);
        expect(isSegmentBoundary(script)).toBe(true);
    });

    it("is a boundary handed to the scan, even when its children are inline", () => {
        const container = el("<div>Intro text</div>");
        const script = widgetScript("contents", "<span>inline comment</span>");
        container.appendChild(script);
        expect(isSegmentBoundary(script)).toBe(true);
        const scan = segmentParagraph(container);
        expect(scan.descendChildren).toEqual([script]);
        expect(scan.units).toHaveLength(1);
        expect(scan.units[0].nodes).toEqual([container.firstChild]);
    });

    it("makes an inline wrapper around it a boundary via the recheck walk", () => {
        const container = el("<div>before <span class=\"w\"></span> after</div>");
        const wrapper = container.querySelector(".w") as HTMLElement;
        wrapper.appendChild(widgetScript("contents", "<div>Comment</div>"));
        expect(isSegmentBoundary(wrapper)).toBe(true);
    });

    it("an ordinary, unrendered script stays out of any boundary decision", () => {
        const container = el("<div>before <span class=\"w\"></span> after</div>");
        const wrapper = container.querySelector(".w") as HTMLElement;
        wrapper.appendChild(widgetScript(null, "<div>Comment</div>"));
        expect(isSegmentBoundary(wrapper)).toBe(false);
    });
});

describe("segmentParagraph — <ruby> annotations stay inline and are never unwrapped", () => {
    it("merges inline runs containing <ruby> with browser UA ruby display values and <rp>", () => {
        // Real browsers give <ruby> display:ruby, <rt> display:ruby-text,
        // <rb> display:ruby-base and <rp> display:none.
        const p = el(
            '<p><span>これは</span>' +
            '<ruby style="display:ruby"><rb style="display:ruby-base">日本語</rb>' +
            '<rp style="display:none">(</rp><rt style="display:ruby-text">にほんご</rt><rp style="display:none">)</rp></ruby>' +
            '<span>です。</span></p>'
        );
        const scan = segmentParagraph(p);
        expect(scan.units).toHaveLength(1);
        expect(scan.units[0].wholeElement).toBe(true);
        expect(scan.descendChildren).toEqual([]);
    });

    it("merges adjacent <ruby> elements without direct text nodes into one unit", () => {
        const p = el(
            '<p><ruby style="display:ruby">日本<rt style="display:ruby-text">にほん</rt></ruby>' +
            '<ruby style="display:ruby">語<rt style="display:ruby-text">ご</rt></ruby></p>'
        );
        const scan = segmentParagraph(p);
        expect(scan.units).toHaveLength(1);
        expect(scan.units[0].wholeElement).toBe(true);
        expect(scan.descendChildren).toEqual([]);
    });

    it("does not unwrap a lone <ruby> child into its own container", () => {
        const p = el(
            '<p><ruby style="display:ruby"><rb style="display:ruby-base">漢字</rb>' +
            '<rt style="display:ruby-text">かんじ</rt></ruby></p>'
        );
        const scan = segmentParagraph(p);
        expect(scan.units).toHaveLength(1);
        expect(scan.units[0].wholeElement).toBe(true);
        expect(scan.descendChildren).toEqual([]);
    });

    it("unwraps an outer <span> but stops before <ruby>", () => {
        const p = el(
            '<p><span><ruby style="display:ruby">漢字<rt style="display:ruby-text">かんじ</rt></ruby></span></p>'
        );
        const outerScan = segmentParagraph(p);
        expect(outerScan.units).toHaveLength(0);
        expect(outerScan.descendChildren).toEqual([p.querySelector("span")]);

        const innerScan = segmentParagraph(p.querySelector("span")!);
        expect(innerScan.units).toHaveLength(1);
        expect(innerScan.descendChildren).toEqual([]);
    });

    it("keeps a styled inline-block/inline-flex <ruby> with box chrome inside the sentence", () => {
        const p = el(
            '<p>これは<ruby style="display:inline-block;padding:2px;background-color:#eee">日本語' +
            '<rt style="display:block">にほんご</rt></ruby>の文章です。</p>'
        );
        expect(isSegmentBoundary(p.querySelector("ruby")!)).toBe(false);
        const scan = segmentParagraph(p);
        expect(scan.units).toHaveLength(1);
        expect(scan.units[0].wholeElement).toBe(true);
        expect(scan.descendChildren).toEqual([]);
    });

    it("merges inline runs containing a restyled inline-flex <ruby> with block <rt>", () => {
        const p = el(
            '<p><span>これは</span>' +
            '<ruby style="display:inline-flex">日本語<rt style="display:block">にほんご</rt></ruby>' +
            '<span>です。</span></p>'
        );
        const scan = segmentParagraph(p);
        expect(scan.units).toHaveLength(1);
        expect(scan.units[0].wholeElement).toBe(true);
        expect(scan.descendChildren).toEqual([]);
    });

    it("does not turn an empty or <rp>-only <ruby> into a unit", () => {
        const empty = el('<p><ruby style="display:ruby"><rp style="display:none">(</rp><rp style="display:none">)</rp></ruby></p>');
        expect(segmentParagraph(empty).units).toHaveLength(0);
    });

    it("recognizes a lone ruby container by its tag or by its display alone", () => {
        // A restyled <ruby> no longer computes to display:ruby, and a page can
        // build ruby out of plain spans: either signal has to be enough.
        const byTag = el('<p><ruby style="display:inline-block">漢字<rt>かんじ</rt></ruby></p>');
        expect(segmentParagraph(byTag).units).toHaveLength(1);
        expect(segmentParagraph(byTag).descendChildren).toEqual([]);

        const byDisplay = el(
            '<p><span style="display:ruby">漢字<span style="display:ruby-text">かんじ</span></span></p>'
        );
        expect(segmentParagraph(byDisplay).units).toHaveLength(1);
        expect(segmentParagraph(byDisplay).descendChildren).toEqual([]);
    });

    it("does not count an empty <ruby> as content when its <rt> is a block", () => {
        // An annotation slot not filled in yet: the lone <span> next to it is
        // still the only content, so it is unwrapped rather than merged.
        const p = el('<p><span>text</span><ruby style="display:ruby"><rt style="display:block"></rt></ruby></p>');
        const scan = segmentParagraph(p);
        expect(scan.units).toHaveLength(0);
        expect(scan.descendChildren).toContain(p.querySelector("span"));
    });
});
