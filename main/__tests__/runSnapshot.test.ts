// @vitest-environment jsdom
//
// Unit tests for main/dom/runSnapshot.ts — "is this still the run the request
// was read from?", asked right before a translation is written back.
import { beforeEach, describe, expect, it } from "vitest";
import { segmentParagraph } from "@/main/dom/segments";
import { createRunLocator, driftBetween, snapshotRun, textsWrittenSince, type RunSnapshot } from "@/main/dom/runSnapshot";

beforeEach(() => {
    document.body.innerHTML = "";
});

function el(html: string): HTMLElement {
    document.body.innerHTML = html;
    return document.body.firstElementChild as HTMLElement;
}

const snapshots = (container: HTMLElement): RunSnapshot[] =>
    segmentParagraph(container).units.map((unit) => snapshotRun(unit.nodes));

/** What `edit` does to the only run of `html`, as the write-back sees it. */
function driftAfter(html: string, edit: (p: HTMLElement) => void) {
    const p = el(html);
    const [before] = snapshots(p);
    edit(p);
    const found = createRunLocator()(p, before);
    return { p, before, found, drift: found && driftBetween(before, found.run) };
}

/** Wrap a word the way annotation userscripts do. */
function annotate(p: HTMLElement, start: number, length: number) {
    const word = (p.firstChild as Text).splitText(start);
    word.splitText(length);
    const ruby = document.createElement("ruby");
    word.replaceWith(ruby);
    ruby.append(word, document.createElement("rt"));
}

describe("driftBetween", () => {
    it("is none for a run nobody touched", () => {
        expect(driftAfter("<p>The <b>quick</b> fox.</p>", () => {}).drift).toBe("none");
    });

    it("does not count what we put there ourselves", () => {
        const { drift } = driftAfter("<p>The <b>quick</b> fox.</p>", (p) => {
            p.append(document.createElement("duo-loading"));
            p.querySelector("b")!.append(document.createElement("duo-loading"));
        });
        expect(drift).toBe("none");
    });

    it("is text when a text node says something else, or is another one in the same place", () => {
        expect(driftAfter("<p>Ends in <b>10</b> s.</p>", (p) => {
            (p.querySelector("b")!.firstChild as Text).data = "9";
        }).drift).toBe("text");
        expect(driftAfter("<p>Ends in <b>10</b> s.</p>", (p) => {
            p.querySelector("b")!.textContent = "9";
        }).drift).toBe("text");
    });

    it("is shape when a text node was split", () => {
        const { drift, before, found } = driftAfter("<p>The quick fox.</p>", (p) => annotate(p, 4, 5));
        expect(drift).toBe("shape");
        expect(found!.run.words).toBe(before.words);
    });

    it("is shape when the very same text node sits in a new element", () => {
        const { drift } = driftAfter("<p>The <b>quick</b> fox.</p>", (p) => {
            const i = document.createElement("i");
            i.append(p.lastChild!);
            p.append(i);
        });
        expect(drift).toBe("shape");
    });

    it("is shape when an element without any text was replaced", () => {
        const { drift } = driftAfter('<p>Press <img alt=""> to go on.</p>', (p) => {
            p.querySelector("img")!.replaceWith(document.createElement("img"));
        });
        expect(drift).toBe("shape");
    });
});

describe("textsWrittenSince", () => {
    it("names the rewritten and the new text nodes, not the ones left alone", () => {
        const { p, before, found } = driftAfter("<p>Ends in <b>10</b> s <i>or</i> so.</p>", (p) => {
            (p.querySelector("b")!.firstChild as Text).data = "9";
            p.querySelector("i")!.textContent = "or";
        });
        expect(textsWrittenSince(before, found!.run))
            .toEqual([p.querySelector("b")!.firstChild, p.querySelector("i")!.firstChild]);
    });
});

describe("createRunLocator", () => {
    it("finds a run whose first node was emptied by the split", () => {
        const { p, found } = driftAfter("<p>The quick fox.</p>", (p) => annotate(p, 0, 3));
        expect((p.firstChild as Text).data).toBe("");
        expect(found!.unit.nodes).toContain(p.lastChild);
    });

    it("recognizes a run rebuilt out of new nodes by its words", () => {
        const { found } = driftAfter("<p>The <b>quick</b> fox.</p>", (p) => {
            p.innerHTML = "The <i>quick</i>\n  fox.";
        });
        expect(found).not.toBeNull();
    });

    it("gives up on a run rebuilt with other words", () => {
        expect(driftAfter("<p>The quick fox.</p>", (p) => { p.innerHTML = "A slow turtle."; }).found).toBeNull();
    });

    it("does not take a shared blank node for the run", () => {
        const p = el("<p><b>One</b> <i>two</i></p>");
        const [before] = snapshots(p);
        const blank = p.childNodes[1];
        p.innerHTML = "<b>Something</b><i>else</i>";
        p.insertBefore(blank, p.lastChild);
        expect(createRunLocator()(p, before)).toBeNull();
    });

    it("keeps the runs of one container apart", () => {
        const div = el("<div>First run.<ul><li>item</li></ul>Second run.</div>");
        const [first, second] = snapshots(div);
        div.querySelector("ul")!.replaceWith(document.createElement("hr"));
        const locate = createRunLocator();
        expect(locate(div, second)!.run.words).toBe("Second run.");
        expect(locate(div, first)!.run.words).toBe("First run.");
    });

    it("hands two identical rebuilt runs out one each, and merged ones only once", () => {
        const div = el("<div>Same words.<hr>Same words.</div>");
        const [first, second] = snapshots(div);
        div.innerHTML = "Same words.<hr>Same words.";
        let locate = createRunLocator();
        const found = [locate(div, first)!, locate(div, second)!];
        expect(found[0].unit.nodes).toEqual([div.firstChild]);
        expect(found[1].unit.nodes).toEqual([div.lastChild]);

        const merged = el("<div>One half.<hr>Other half.</div>");
        const halves = snapshots(merged);
        merged.querySelector("hr")!.remove();
        locate = createRunLocator();
        expect(locate(merged, halves[0])!.run.words).toBe("One half.Other half.");
        expect(locate(merged, halves[1])).toBeNull();
    });
});
