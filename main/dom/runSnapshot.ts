// "Is this still the run the request was read from?" — asked right before a
// translation is written back.
//
// A request takes 0.3 s to several seconds, and the page owns the nodes it was
// read from. Highlighters and annotation userscripts split text nodes, a
// framework re-renders the paragraph, a chat UI keeps appending to it. Writing
// the answer into the nodes remembered from the request then puts a DOUBLE
// translation in the middle of the sentence (`splitText` leaves the remembered
// node holding only the words before the split), and in SINGLE mixes the
// translation with source text the page moved elsewhere — which a restore
// cannot undo, because the mix is what gets recorded as the source.
//
// So the run is photographed when the request leaves, and looked up again in
// the live segmentation when the answer lands. What to do about a difference is
// the caller's decision (content.ts translateUnits); this module only says
// which run it is now and how far it has drifted.
import { segmentParagraph, type TranslationUnit, type UnitContainer } from "@/main/dom/segments";
import { isOwnUnitOutput } from "@/main/dom/unitHit";
import { comparableText, getTextNodesAndTextOfNodes } from "@/main/dom/textNodes";
import { contentValid } from "@/utils/dom";

export interface RunSnapshot {
    /** Every node of the run in document order, inline children included; ours left out. */
    nodes: Node[];
    /** Parent of each `nodes` entry. A node wrapped in a new element is not where it was. */
    parents: (Node | null)[];
    /** Text of each `nodes` entry, null for anything but a text node. */
    data: (string | null)[];
    /** The text nodes that make up the run's words. */
    texts: Text[];
    /** Those words, whitespace collapsed. */
    words: string;
}

export function snapshotRun(runNodes: readonly ChildNode[]): RunSnapshot {
    const nodes: Node[] = [];
    const parents: (Node | null)[] = [];
    const data: (string | null)[] = [];
    const walk = (node: Node) => {
        // An indicator or a translation inside the run comes and goes with our
        // own batches; it says nothing about what the page did.
        if (isOwnUnitOutput(node)) return;
        nodes.push(node);
        parents.push(node.parentNode);
        data.push(node.nodeType === Node.TEXT_NODE ? (node as Text).data : null);
        node.childNodes.forEach(walk);
    };
    runNodes.forEach(walk);
    const { textNodes, text } = getTextNodesAndTextOfNodes([...runNodes]);
    return { nodes, parents, data, texts: textNodes, words: comparableText(text) };
}

/**
 * How far a run is from what it was.
 *
 * - `none`: the very same nodes, in the same places, saying the same.
 * - `text`: the same elements with a text node in every place there was one —
 *   a counter ticking, a text node swapped for a fresh one. What was read from
 *   the old text slots still has a slot to be written to.
 * - `shape`: anything else.
 */
export type RunDrift = "none" | "text" | "shape";

export function driftBetween(before: RunSnapshot, now: RunSnapshot): RunDrift {
    if (before.nodes.length !== now.nodes.length) return "shape";
    let drift: RunDrift = "none";
    for (let i = 0; i < before.nodes.length; i++) {
        if (before.parents[i] !== now.parents[i]) return "shape";
        if (before.nodes[i] !== now.nodes[i]) {
            if (before.data[i] === null || now.data[i] === null) return "shape";
            drift = "text";
        } else if (before.data[i] !== now.data[i]) {
            drift = "text";
        }
    }
    return drift;
}

/** The text nodes of `now` holding something the page wrote after `before` was taken. */
export function textsWrittenSince(before: RunSnapshot, now: RunSnapshot): Text[] {
    const held = new Map<Node, string | null>();
    before.nodes.forEach((node, i) => held.set(node, before.data[i]));
    return now.texts.filter(text => held.get(text) !== text.data);
}

export interface LocatedRun {
    unit: TranslationUnit;
    run: RunSnapshot;
}

/**
 * Finds the run a snapshot was taken of in its container's current
 * segmentation, or null when the page left nothing to recognize it by.
 *
 * By a text node they share first: identity survives a split, a wrap and an
 * append, and the words need not match. Then by the words, for a run the page
 * rebuilt out of new nodes. Each current run is handed out once — two answers
 * for what has become one run cannot both be its translation.
 *
 * One locator per write-back pass: it segments each container once, however
 * many of its units are in the batch, and is only valid until the DOM changes.
 */
export function createRunLocator(): (container: UnitContainer, before: RunSnapshot) => LocatedRun | null {
    interface Layout {
        runs: LocatedRun[];
        byText: Map<Text, LocatedRun>;
    }
    const layouts = new Map<UnitContainer, Layout>();
    const claimed = new Set<LocatedRun>();

    const layoutOf = (container: UnitContainer): Layout => {
        let layout = layouts.get(container);
        if (!layout) {
            const runs = segmentParagraph(container).units.map(unit => ({ unit, run: snapshotRun(unit.nodes) }));
            const byText = new Map<Text, LocatedRun>();
            for (const located of runs) {
                for (const text of located.run.texts) byText.set(text, located);
            }
            layouts.set(container, layout = { runs, byText });
        }
        return layout;
    };

    return (container, before) => {
        const { runs, byText } = layoutOf(container);
        let found: LocatedRun | undefined;
        for (const text of before.texts) {
            // A blank node between inline children is no evidence either way.
            found = contentValid(text) ? byText.get(text) : undefined;
            if (found) break;
        }
        if (!found && before.words !== "") {
            found = runs.find(located => !claimed.has(located) && located.run.words === before.words);
        }
        if (!found || claimed.has(found)) return null;
        claimed.add(found);
        return found;
    };
}
