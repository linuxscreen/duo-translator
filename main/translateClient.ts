import { ACTION, AI_PREFIX, AI_REQUEST_TIMEOUT, APP_NAME_WITH_SUFFIX, CONFIG_KEY, EXCLUDE_CHILD_ELEMENT_TAGS, API_REQUEST_TIMEOUT, TRANSLATE_INDICATOR_TAG, TRANSLATE_SERVICE, VIEW_STRATEGY } from "@/main/constants";
import { sendMessageToBackgroundOrThrow } from "../utils/message";
import { abortableRequest } from "@/utils/abortableRequest";
import { ERROR_SCOPE, reportRequestError } from "@/main/errorReport";
import { getConfig } from "@/utils/db";
import { defineUnlistedScript } from "wxt/utils/define-unlisted-script";
import { isTraditionalChinese } from "@/utils/language";
import { contentInvisible, decodeHtmlText } from "@/utils/dom";
import type { TranslationUnit, UnitContainer, UnitRange } from "@/main/dom/segments";
import { unitRangeOf } from "@/main/dom/unitHit";
import { isFormulaElement, isTranslateIndicator } from "@/main/dom/predicates";

//#region types
// ---------------------------------------------------------------------------
// Domain types
// ---------------------------------------------------------------------------

// UnitRange is a unit concept and lives with the segmentation; re-exported here
// because it is part of TranslateResult's shape.
export type { UnitContainer, UnitRange } from "@/main/dom/segments";

/** Where a node of a unit stood when its source was read and, for a text node, that source. */
export interface SourceNode {
    node: ChildNode;
    parent: Node;
    text?: string;
}

export class TranslateResult {
    translatedMappedHtmlText: string; // translated innerHtml of the mapped tag element, for example <b0>translated text</b0>, or <a i=0>translated text</a>(google translate)
    sourceLang: string;
    score: number;
    rawText: string = "";
    rawTextLength: number = 0; // original text length, sum of all text nodes length
    translatedCopyElement?: HTMLElement; // a translated copy of the original element use for double view strategy
    // First entry is the unit container itself (which may be a ShadowRoot),
    // then the child elements of it that carry a <bN> mapping tag.
    originalSliceElements?: UnitContainer[];
    /** SINGLE only: the unit's nodes as they were read, in document order — what a restore goes by. */
    sourceLayout?: SourceNode[];
    rawMappedHtmlText?: string; // original innerHtml of the mapped tag element, for example <b0>original text</b0>
    translatedHtmlText?: string; // translated innerHtml of the original tag element, for example <p class="x" id="y">translated text</p>
    targetLang?: string;
    textNodes?: Text[];
    textIndexMap?: Map<number, number>; // key: text node index, value: corresponding childNode of original element(ancestor of text node) index
    /** Google only: the opaque atoms (formulas) of the unit, see PreProcessResult.atoms. */
    atoms?: OpaqueAtom[];
    replacedTextNodes?: Text[]; // use for SINGLE view strategy, text nodes that have been replaced(has been translated or restored)
    /**
     * SINGLE only: what each node in `replacedTextNodes` held BEFORE we wrote
     * our translation into it.
     *
     * This view leaves no copy of the source in the page, so a later
     * re-translation of the same unit (the page grew it) has nothing to
     * serialize: reading the DOM would hand our own output back to the provider.
     * Feeding this map in as a `SourceTextResolver` rebuilds the source without
     * restoring the page first, so the old translation stays on screen for the
     * whole round trip.
     *
     * Nodes the write-back minted itself map to "" — they contribute nothing to
     * the source but must still be collected, since they hold output to clear.
     */
    sourceText?: Map<Text, string>;
    unit?: TranslationUnit; // the logical paragraph this result belongs to
    // SINGLE only: the unit's span among the container's direct children, as
    // exclusive boundary anchors (null = container edge). Write-back and
    // restore stay inside this range so sibling units are never touched.
    unitRange?: UnitRange;

    constructor(rawTranslatedText: string, sourceLang: string, score: number) {
        this.translatedMappedHtmlText = rawTranslatedText;
        this.sourceLang = sourceLang;
        this.score = score;
    }
}

export class TranslateParams {
    constructor(
        public serviceName: string,
        public targetLang: string,
        public sourceLang?: string,
        public defaultStrategy?: string,
        public autoTrigger?: boolean,
        public isBody?: boolean,
    ) { }
}
// Backward-compatible alias for existing call sites that use lowercase name.
export { TranslateParams as translateParams };

export default defineUnlistedScript(() => { });

//#endregion

//#region dom
// ---------------------------------------------------------------------------
// DOM-level helpers used by content scripts
// ---------------------------------------------------------------------------
/**
 * An element that travels through translation as one empty placeholder — a
 * rendered formula (see `isFormulaElement`). Nothing inside it is read or sent;
 * the provider only decides where it sits in the translated sentence.
 *
 * The `<bN>` serialization carries it as an empty `<bN></bN>`, which is all the
 * write-back needs. The Google path addresses text nodes instead of elements
 * (`<a i=N>`), so an atom needs a slot of its own there, and these two fields
 * are what build and resolve it.
 */
export interface OpaqueAtom {
    /** Index of the text node it precedes (== textNodes.length when it comes last). */
    before: number;
    /** Index, among the unit's top-level nodes, of the node that holds it. */
    childIndex: number;
}

class PreProcessResult {
    elements: UnitContainer[]; // container first, then the descendants that need a mapping tag
    mappedHtmlText: string;
    textNodes: Text[]; // text nodes that need to be deleted, which come from the child text nodes of element
    /** Source content of each `textNodes` entry, index-aligned. Equals its
     *  live `textContent` unless a `sourceTextOf` override supplied it. */
    sourceTexts: string[];
    text: string;
    totalTextNodesLength: number;
    textIndexMap: Map<number, number>
    /** Opaque atoms in document order. */
    atoms: OpaqueAtom[];
    /** Every node read, in document order. See TranslateResult.sourceLayout. */
    layout: SourceNode[];

    constructor(elements: UnitContainer[], mappedHtmlText: string, textNodes: Text[], sourceTexts: string[], text: string, totalTextNodesLength: number, textIndexMap: Map<number, number>, atoms: OpaqueAtom[] = [], layout: SourceNode[] = []) {
        this.elements = elements;
        this.mappedHtmlText = mappedHtmlText;
        this.textNodes = textNodes;
        this.sourceTexts = sourceTexts;
        this.text = text;
        this.totalTextNodesLength = totalTextNodesLength;
        this.textIndexMap = textIndexMap
        this.atoms = atoms
        this.layout = layout
    }
}

/**
 * What a text node's SOURCE content is — the answer the live DOM cannot give
 * once the SINGLE view has overwritten it.
 *
 * Returning `undefined` means "the page's own content is the source", which is
 * the normal case and every case under DOUBLE. See `TranslateResult.sourceText`.
 */
export type SourceTextResolver = (node: Text) => string | undefined;

export function getElementPreProcessResult(element: UnitContainer, viewStrategy: VIEW_STRATEGY, nodes?: ChildNode[], sourceTextOf?: SourceTextResolver): PreProcessResult {
    let i = 0;
    let totalTextNodesLength = 0;
    let text = "";
    const elements: UnitContainer[] = [];
    const processParent = document.createElement("div");
    const textNodes: Text[] = [];
    const sourceTexts: string[] = [];
    const atoms: OpaqueAtom[] = [];
    const layout: SourceNode[] = [];
    // Default (whole element) keeps the legacy byte-identical serialization;
    // a caller passing a unit's node list scopes everything to that unit.
    const rootNodes: ChildNode[] = nodes ?? Array.from(element.childNodes);

    // flag all children of the element that textNode is not empty
    let textNotEmptyElementSet = new Set<HTMLElement>();
    if (viewStrategy === VIEW_STRATEGY.DOUBLE) {
        let notEmptyNodes: Node[] = [];
        let stack = [...rootNodes];
        while (stack.length > 0) {
            let pop = stack.pop();
            if (!pop) continue;
            if (pop.nodeType === Node.TEXT_NODE && !contentInvisible(pop)) {
                notEmptyNodes.push(pop);
            }
            if (pop.nodeType === Node.ELEMENT_NODE) {
                let p = pop as HTMLElement;
                if (EXCLUDE_CHILD_ELEMENT_TAGS.has(p.tagName)) continue;
                // A formula is content the translation must keep, whether or
                // not it holds text — so it keeps its ancestors alive like a
                // text node does, and is not looked into.
                if (isFormulaElement(p)) {
                    notEmptyNodes.push(p);
                    continue;
                }
                stack.push(...pop.childNodes);
            }
        }
        notEmptyNodes.forEach(node => {
            while (node.parentNode !== element && node.parentNode?.nodeType === Node.ELEMENT_NODE) {
                textNotEmptyElementSet.add(node.parentNode as HTMLElement);
                node = node.parentNode;
            }
        });
    }

    elements.push(element);
    const removeChildren: Node[] = []
    let textIndex = 0
    let textIndexMap = new Map<number, number>()
    let index = 0
    const process = (isSon: boolean, node: Node | null, parent: HTMLElement) => {
        if (!node) return;
        // Our own translating indicator. It sits among the container's children
        // while the batch is in flight, and the whole-element path re-reads
        // `element.childNodes` HERE — after it was inserted. Serializing it
        // would ship `<bN></bN>` scaffolding to the provider and, worse, change
        // the cache key of every paragraph translated while a spinner is up.
        // Skipped before any index bookkeeping, so the <bN> numbering is
        // identical with and without one.
        if (isTranslateIndicator(node)) return;
        if (node.nodeType === Node.ELEMENT_NODE) {
            const ele = node as HTMLElement;
            layout.push({ node: ele, parent: ele.parentNode! });
            // A rendered formula goes out as ONE empty placeholder and its
            // subtree is never read: no glyph text reaches the provider, no
            // text node of it is collected (so nothing overwrites or clears it),
            // and the write-back moves the element as a whole to wherever the
            // translated sentence puts its tag. Ahead of the empty-element test
            // below, which would drop a text-free formula from the DOUBLE copy.
            if (isFormulaElement(ele)) {
                parent.appendChild(document.createElement("b" + i));
                elements.push(ele);
                i++;
                atoms.push({ before: textNodes.length, childIndex: index });
                if (isSon) {
                    index++
                }
                return
            }
            // ignore empty element in double mode
            if (viewStrategy === VIEW_STRATEGY.DOUBLE && !textNotEmptyElementSet.has(ele)) {
                removeChildren.push(ele)
                return
            }
            const rootProcessedElement = document.createElement("b" + i);
            parent.appendChild(rootProcessedElement);
            elements.push(ele);
            i++;
            for (const child of node.childNodes) process(false, child, rootProcessedElement);
            if (isSon) {
                index++
            }
        } else if (node.nodeType === Node.TEXT_NODE) {
            const textNode = node as Text;
            if (contentInvisible(textNode)) return;
            // The node's SOURCE content, which is what a provider must be given.
            // Under SINGLE the node may already hold a translation of ours — see
            // SourceTextResolver. The visibility test above stays on the live
            // content on purpose: a node holding our output is a real slot in
            // the run and has to be collected (so the write-back reuses it),
            // even when its source contribution turns out to be empty.
            const content = sourceTextOf?.(textNode) ?? textNode.textContent;
            totalTextNodesLength += content.length;
            text += content;
            textNodes.push(textNode);
            sourceTexts.push(content);
            layout.push({ node: textNode, parent: textNode.parentNode!, text: content });
            textIndexMap.set(textIndex, index)
            textIndex++
            if (isSon) {
                index++
            }
            parent.appendChild(document.createTextNode(content));
        } else {
            if (viewStrategy === VIEW_STRATEGY.DOUBLE) {
                removeChildren.push(node)
            }
        }
    };
    rootNodes.forEach(child => process(true, child, processParent));
    if (viewStrategy === VIEW_STRATEGY.DOUBLE) {
        removeChildren.forEach(child => child.parentNode?.removeChild(child))
    }
    return { elements, mappedHtmlText: processParent.innerHTML, textNodes: textNodes, sourceTexts, totalTextNodesLength, text, textIndexMap, atoms, layout };
}

export function updateTranslateElementContent(rawTranslatedHtml: string, originalElements: UnitContainer[], range?: UnitRange) {
    if (originalElements.length === 0 || rawTranslatedHtml === "") return;

    const container = originalElements[0];
    // Anchors invalidated by page mutations degrade to whole-container writes.
    const rangeStart = range?.start && range.start.parentNode === container ? range.start : null;
    const rangeEnd = range?.end && range.end.parentNode === container ? range.end : null;

    const translatedElement = document.createElement("div");
    translatedElement.innerHTML = rawTranslatedHtml;
    const replacedTextNodes: Text[] = [];
    const element2TextNodes: Map<UnitContainer, Text[]> = new Map();
    const element2TextNodeIndex: Map<UnitContainer, number> = new Map();

    /** Direct children of the container inside the unit range (whole list when unbounded). */
    function containerChildNodes(): ChildNode[] {
        const out: ChildNode[] = [];
        let node = rangeStart ? rangeStart.nextSibling : container.firstChild;
        while (node && node !== rangeEnd) {
            out.push(node);
            node = node.nextSibling;
        }
        return out;
    }

    /** Container-level insert honoring the range end (plain append when unbounded). */
    function appendToContainer(node: Node) {
        if (rangeEnd) {
            container.insertBefore(node, rangeEnd);
        } else {
            container.appendChild(node);
        }
    }

    function getOriginalElement(tagName: string) {
        if (tagName === "DIV") {
            return originalElements[0];
        } else {
            const num = parseInt(tagName.replace("B", ""));
            if (isNaN(num) || num + 1 >= originalElements.length) return null;
            return originalElements[num + 1];
        }
    }

    function getNextTextNode(element: UnitContainer): Text {
        let textNodes = element2TextNodes.get(element);
        if (textNodes === undefined) {
            const candidates = element === container ? containerChildNodes() : Array.from(element.childNodes);
            textNodes = candidates.filter(node => node.nodeType === Node.TEXT_NODE) as Text[];
            element2TextNodes.set(element, textNodes)
            element2TextNodeIndex.set(element, 0)
        }
        let index = element2TextNodeIndex.get(element) || 0
        if (index >= textNodes.length) {
            return document.createTextNode('')
        }
        element2TextNodeIndex.set(element, index + 1)
        return textNodes[index]
    }

    function translate(node: Node | null) {
        if (!node) return;
        if (node.nodeType === Node.TEXT_NODE) {
            const textParent = node.parentElement;
            if (!textParent) return;
            const original = getOriginalElement(textParent.tagName)
            if (!original) return;
            let textNode = getNextTextNode(original)
            textNode.textContent = node.textContent
            replacedTextNodes.push(textNode);
            if (original === container) {
                appendToContainer(textNode);
            } else {
                original.appendChild(textNode);
            }
            return;
        }
        if (node.nodeType === Node.ELEMENT_NODE) {
            const ele = node as HTMLElement;
            for (const child of node.childNodes) translate(child);
            const eleParent = ele.parentElement;
            if (eleParent) {
                const originalParent = getOriginalElement(eleParent.tagName)
                if (!originalParent) return;
                const original = getOriginalElement(ele.tagName)
                if (!original) return;
                if (originalParent === container) {
                    appendToContainer(original);
                } else {
                    originalParent.appendChild(original);
                }
            }
        }
    }
    translatedElement.childNodes.forEach(translate);
    return replacedTextNodes
}

/**
 * Normalize a legacy container argument into a whole-element unit.
 *
 * Discriminated on `nodeType` rather than `instanceof HTMLElement`: a
 * `ShadowRoot` container is a valid argument and is not an HTMLElement, and the
 * shape test also survives Firefox's Xray wrappers.
 */
function toTranslationUnit(item: UnitContainer | TranslationUnit): TranslationUnit {
    if ((item as Node).nodeType !== undefined) {
        const container = item as UnitContainer;
        return {
            container,
            nodes: Array.from(container.childNodes),
            wholeElement: true,
            translated: false,
        };
    }
    return item as TranslationUnit;
}

export async function getTranslateResult(
    service: string,
    elements: (UnitContainer | TranslationUnit)[],
    targetLang: string,
    viewStrategy: VIEW_STRATEGY,
    signal?: AbortSignal,
    /**
     * Where the source text of an already-overwritten node comes from. Only
     * SINGLE re-translations pass one; see TranslateResult.sourceText.
     */
    sourceTextOf?: SourceTextResolver,
): Promise<TranslateResult[]> {
    if (!elements || elements.length === 0) return [];

    // One pending entry per unit that survives preprocessing — kept aligned
    // as an object instead of parallel arrays so later drops can't misalign
    // the annotations.
    interface PendingUnit {
        unit: TranslationUnit;
        pre: PreProcessResult;
        text: string;
        copy?: HTMLElement;
        range?: UnitRange;
    }
    const pendings: PendingUnit[] = [];

    for (const item of elements) {
        const unit = toTranslationUnit(item);
        let element = unit.container;
        let nodes: ChildNode[] | undefined = unit.wholeElement ? undefined : unit.nodes;
        let copy: HTMLElement | undefined;
        let range: UnitRange | undefined;
        if (viewStrategy === VIEW_STRATEGY.DOUBLE) {
            // The detached copy holds only this unit's nodes, so downstream
            // preprocessing/translation of the copy needs no node scoping.
            copy = document.createElement("span");
            for (const node of unit.nodes) copy.appendChild(node.cloneNode(true));
            // The copy IS the translation-to-be, so nothing we put into the
            // page belongs in it: a translating indicator, or a translation
            // and its divide, nested inside one of the unit's elements. None
            // of them can be there while units do not overlap — but when one
            // inner container's request was still out as its parent's run
            // swallowed it (content.ts dropSwallowedMarks), its spinner sat
            // inside the run and was cloned into the parent's translation,
            // where nothing would ever take it down. A nested translation
            // would be serialized from here as source and translated again.
            // Stripped from the clone only; the page is not touched.
            for (const own of copy.querySelectorAll(`${TRANSLATE_INDICATOR_TAG}, .duo-translation, .duo-divide`)) own.remove();
            element = copy;
            nodes = undefined;
        } else {
            // SINGLE writes back into the live container — capture the unit's
            // exclusive boundary anchors before anything moves.
            range = unitRangeOf(unit);
        }
        // DOUBLE preprocesses a detached CLONE, whose text nodes are not the
        // ones the resolver knows — and does not need to be: that view never
        // overwrites the page's source, so the clone already carries it.
        const pre = getElementPreProcessResult(element, viewStrategy, nodes, copy ? undefined : sourceTextOf);
        if (pre.mappedHtmlText.trim() === "") continue;
        let text: string;
        if (service === TRANSLATE_SERVICE.GOOGLE) {
            // One slot per text node, plus an EMPTY slot per opaque atom at its
            // place in document order, numbered after the text nodes. Google
            // returns an empty anchor where the sentence wants it, which is
            // what lets googleTranslate put the formula there.
            text = "";
            let atom = 0;
            const atomSlots = () => {
                while (atom < pre.atoms.length && pre.atoms[atom].before <= index) {
                    text += `<a i=${pre.textNodes.length + atom}></a>`
                    atom++
                }
            }
            let index = 0;
            for (; index < pre.textNodes.length; index++) {
                atomSlots()
                text += `<a i=${index}>${pre.sourceTexts[index]}</a>`
            }
            atomSlots()
        } else {
            text = pre.mappedHtmlText;
        }
        pendings.push({ unit, pre, text, copy, range });
    }
    if (pendings.length === 0) return [];

    const results = await translateTexts(service, pendings.map(p => p.text), targetLang, signal);
    if (!results) return [];

    const out: TranslateResult[] = [];
    for (let i = 0; i < results.length && i < pendings.length; i++) {
        const result = results[i];
        const pending = pendings[i];
        // Echoed translation (same as source) — nothing to change, drop it.
        if (pending.text === result.translatedMappedHtmlText) continue;
        result.unit = pending.unit;
        attachSource(result, pending.pre, service);
        if (viewStrategy === VIEW_STRATEGY.DOUBLE) {
            result.translatedCopyElement = pending.copy;
        } else {
            result.unitRange = pending.range;
        }
        out.push(result);
    }
    return out;
}

/** Tie a provider's answer to the nodes it is written back into. */
function attachSource(result: TranslateResult, pre: PreProcessResult, service: string) {
    result.originalSliceElements = pre.elements
    result.sourceLayout = pre.layout
    result.rawMappedHtmlText = pre.mappedHtmlText;
    result.rawTextLength = pre.totalTextNodesLength;
    result.rawText = pre.text
    if (service === TRANSLATE_SERVICE.GOOGLE) {
        result.textIndexMap = pre.textIndexMap
        result.atoms = pre.atoms
    }
    result.textNodes = pre.textNodes
}

/**
 * SINGLE: point an answer at the text nodes its run holds NOW, for a run whose
 * elements are the ones it was read from but whose text the page has changed
 * since. What the page says now also becomes the source a restore replays.
 *
 * False, with nothing touched, when the run no longer offers the same slots —
 * a text node the page emptied is not collected, and every slot after it would
 * receive its neighbour's translation.
 */
export function rereadSingleSource(
    result: TranslateResult,
    unit: TranslationUnit,
    service: string,
    sourceTextOf?: SourceTextResolver,
): boolean {
    const pre = getElementPreProcessResult(
        unit.container, VIEW_STRATEGY.SINGLE, unit.wholeElement ? undefined : unit.nodes, sourceTextOf);
    const elements = result.originalSliceElements
    if (pre.textNodes.length !== result.textNodes?.length
        || pre.elements.length !== elements?.length
        || pre.elements.some((element, i) => element !== elements[i])) return false
    attachSource(result, pre, service)
    return true
}

/**
 * Split a Google reply into its indexed slots and the bare text between them.
 *
 * Empty slots are dropped, except those numbered `keepEmptyFrom` and up: those
 * are opaque atoms (see OpaqueAtom), which are empty by construction and whose
 * position is the whole point.
 */
export function parseIndexedText(input: string, keepEmptyFrom: number = Infinity): { index: number, text: string }[] {
    const result: { index: number, text: string }[] = []

    const regex = /<a\b[^>]*\bi\s*=\s*["']?(-?\d+)["']?[^>]*>([\s\S]*?)<\/a>/gi

    let lastIndex = 0
    let match: RegExpExecArray | null

    while ((match = regex.exec(input)) !== null) {
        const beforeText = input.slice(lastIndex, match.index)

        if (beforeText) {
            result.push({ index: -1, text: beforeText })
        }

        const index = Number(match[1])
        const text = match[2]

        if (text || (Number.isFinite(index) && index >= keepEmptyFrom)) {
            result.push({ index: Number.isFinite(index) ? index : -1, text })
        }

        lastIndex = regex.lastIndex
    }

    const restText = input.slice(lastIndex)

    if (restText) {
        result.push({ index: -1, text: restText })
    }

    return result
}

export function googleTranslate(results: TranslateResult[]) {
    for (const result of results) {
        if (!result.originalSliceElements || result.originalSliceElements.length === 0) continue;
        let targetElement = result.originalSliceElements[0]
        // SINGLE per-unit: stay inside the unit's anchor range so sibling
        // units of the same container are never reordered.
        const rangeStart = result.unitRange?.start && result.unitRange.start.parentNode === targetElement
            ? result.unitRange.start : null;
        const rangeEnd = result.unitRange?.end && result.unitRange.end.parentNode === targetElement
            ? result.unitRange.end : null;
        let targetElementChildNodes: ChildNode[]
        if (rangeStart || rangeEnd) {
            targetElementChildNodes = []
            let node = rangeStart ? rangeStart.nextSibling : targetElement.firstChild
            while (node && node !== rangeEnd) {
                targetElementChildNodes.push(node)
                node = node.nextSibling
            }
        } else {
            targetElementChildNodes = Array.from(targetElement.childNodes)
        }
        // Place a node at the start of the unit (container start when unbounded).
        const placeFirst = (node: ChildNode) => {
            if (rangeStart) {
                rangeStart.after(node)
            } else {
                targetElement.prepend(node)
            }
        }
        let emptyNode: ChildNode | null = null
        for (let index = 0; index < targetElementChildNodes.length; index++) {
            const element = targetElementChildNodes[index];
            if (contentInvisible(element)) {
                emptyNode = element
            } else {
                break
            }
        }
        // .filter(node => node.nodeType !== Node.COMMENT_NODE)
        let textNodes = result.textNodes
        if (textNodes === undefined) return
        let indexedTexts = parseIndexedText(result.translatedMappedHtmlText, textNodes.length)
        let replacedTextNodes = [...textNodes]

        let movedNodeSet = new Set<number>()
        let lastMovedNodeIndex = -1
        let lastMovedNode: ChildNode | null = null
        let lastTextNodeIndex = -1
        for (const indexedText of indexedTexts) {
            // A slot numbered past the text nodes is an opaque atom's.
            const atom = result.atoms?.[indexedText.index - textNodes.length]
            if (indexedText.text === "" && !atom) continue
            if (indexedText.index === -1) {
                let textNode = document.createTextNode(decodeHtmlText(indexedText.text))
                if (!lastMovedNode) {
                    placeFirst(textNode)
                } else {
                    lastMovedNode.after(textNode)
                }
                lastMovedNode = textNode
                if (indexedText.text.trim() === "") continue
                lastMovedNodeIndex = -1
                replacedTextNodes.push(textNode)
                continue
            }
            let num = indexedText.index
            let childIndex: number | undefined
            if (atom) {
                // Moves the top-level node holding the formula, exactly as a
                // text slot moves the node holding its text. When that node has
                // already been placed (the formula sits inside an inline child
                // next to text), the formula stays where it is inside it — an
                // atom is never pulled out of its parent the way a text node is.
                childIndex = atom.childIndex
                if (movedNodeSet.has(childIndex)) continue
            } else {
                if (num < 0 || num >= textNodes.length) continue
                textNodes[num].textContent = decodeHtmlText(indexedText.text)
                // console.debug('debug', indexedText.text, textNodes[num].textContent, num, result.translatedCopyElement?.textContent)
                childIndex = result.textIndexMap?.get(num)
                if (childIndex === undefined) continue
                if (movedNodeSet.has(childIndex)) {
                    if (lastMovedNodeIndex === childIndex && lastTextNodeIndex < num) continue
                    lastMovedNode!.after(textNodes[num])
                    lastMovedNode = textNodes[num]
                    continue
                }
            }
            if (!targetElementChildNodes[childIndex]) continue
            if (!lastMovedNode) {
                if (emptyNode) {
                    emptyNode.after(targetElementChildNodes[childIndex])
                } else {
                    placeFirst(targetElementChildNodes[childIndex])
                }
            } else {
                while (lastMovedNode?.nextSibling && contentInvisible(lastMovedNode?.nextSibling)) {
                    lastMovedNode = lastMovedNode!.nextSibling
                }
                lastMovedNode!.after(targetElementChildNodes[childIndex])
            }
            lastMovedNode = targetElementChildNodes[childIndex]
            lastMovedNodeIndex = childIndex
            // An atom's slot number is past every text index; recording it
            // would make the next text of the same node look out of order.
            if (!atom) lastTextNodeIndex = num
            movedNodeSet.add(childIndex)
            // console.debug('debug', result.translatedCopyElement?.textContent)
        }
        result.replacedTextNodes = replacedTextNodes
    }

}

// replace the element content with the translated text
export async function translate(service: string, results: TranslateResult[]): Promise<void> {
    if (service === TRANSLATE_SERVICE.GOOGLE) {
        googleTranslate(results)
        return
    }
    for (const result of results) {
        result.textNodes?.forEach(text => {
            text.textContent = ""
        });
        let textNodes = updateTranslateElementContent(result.translatedMappedHtmlText, result.originalSliceElements || [], result.unitRange);
        result.replacedTextNodes = textNodes
    }
}

/**
 * Put the original text back, use for SINGLE view strategy.
 *
 * Node by node, each to where it stood and to what it said when the source was
 * read (SourceNode), because this may run long after the write-back and the
 * page has been free to change the paragraph in the meantime. Whatever the page
 * added stays where the page put it, and what the page took out stays out: a
 * countdown swaps our text node for its own, and writing the old number back
 * next to it would read "7398".
 */
export async function restore(results: TranslateResult[]): Promise<void> {
    for (const result of results) {
        const container = result.originalSliceElements?.[0];
        if (!result.sourceLayout || !container) continue;
        // A text node gone while EMPTY was not taken out by the page's choice:
        // the write-back needed fewer pieces than there were nodes, and
        // normalize() drops the ones left over. Asked before clearing below.
        const layout = result.sourceLayout.filter(({ node, text }) =>
            container.contains(node) || (text !== undefined && node.textContent === ""));
        result.replacedTextNodes?.forEach(text => {
            text.textContent = ""
        })
        const place = createPlacer(container, layout.map(({ node }) => node), result.unitRange?.end ?? null);
        for (const { node, parent, text } of layout) {
            if (!container.contains(parent)) continue;
            if (text !== undefined) node.textContent = text;
            place(parent, node);
        }
    }
}

/**
 * Arranges `own` nodes in the order they are handed over, per parent, without
 * moving any other child: each one goes where the next own child of that parent
 * is, or behind the last one placed.
 */
function createPlacer(container: UnitContainer, ownNodes: ChildNode[], rangeEnd: ChildNode | null) {
    const own = new Set<Node>(ownNodes);
    const nextOwn: Map<Node, ChildNode | null> = new Map();
    const lastPlaced: Map<Node, ChildNode> = new Map();
    const ownFrom = (node: ChildNode | null): ChildNode | null => {
        while (node && !own.has(node)) node = node.nextSibling;
        return node;
    };
    return (parent: Node, node: ChildNode) => {
        if (!nextOwn.has(parent)) nextOwn.set(parent, ownFrom(parent.firstChild));
        // Step whichever line it is waiting in past it before it moves.
        const from = node.parentNode;
        const inPlace = from === parent && nextOwn.get(parent) === node;
        if (from && nextOwn.get(from) === node) nextOwn.set(from, ownFrom(node.nextSibling));
        if (!inPlace) {
            const next = nextOwn.get(parent);
            const last = lastPlaced.get(parent);
            // An anchor the page has invalidated degrades to an append.
            const end = parent === container && rangeEnd?.parentNode === container ? rangeEnd : null;
            if (next?.parentNode === parent) parent.insertBefore(node, next);
            else parent.insertBefore(node, last?.parentNode === parent ? last.nextSibling : end);
        }
        lastPlaced.set(parent, node);
    };
}
//#endregion

//#region background bridge
// ---------------------------------------------------------------------------
// Thin client over the background translation service.
//
// The provider classes, the registry and the result cache all live in
// background (main/translateService.ts). Content asks by meaning — service id,
// texts, target language — and never builds a provider request, so no API key
// or provider endpoint is reachable from a page context.
// ---------------------------------------------------------------------------

/** Escape plain input before handing it to Baidu's mapped-HTML adapter. */
export function preparePlainTranslationTexts(service: string, texts: string[]): string[] {
    if (service !== TRANSLATE_SERVICE.BAIDU) return texts;
    return texts.map((text) => text
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;"));
}

/** Baidu returns HTML-safe output; input boxes and live captions need text. */
export function readPlainTranslationText(service: string, text: string): string {
    return service === TRANSLATE_SERVICE.BAIDU ? decodeHtmlText(text) : text;
}

/**
 * Translate `texts` with `service`, resolving 1:1 with the input order.
 *
 * Resolves `undefined` only for an unknown service id. A provider that was
 * reached and failed **rejects**, carrying the provider's own reason — callers
 * report it (main/errorReport.ts) instead of silently rendering nothing. See
 * the failure note in main/translateService.ts for why this is not a degrade.
 */
export async function translateTexts(
    service: string,
    texts: string[],
    targetLang: string,
    signal?: AbortSignal | null,
): Promise<TranslateResult[] | undefined> {
    if (texts.length === 0) return [];
    const raw = await abortableRequest<any[] | null>({
        action: ACTION.TRANSLATE_TEXTS,
        abortAction: ACTION.TRANSLATE_TEXTS_ABORT,
        data: { service, texts, targetLang },
        signal,
        cancelOnTimeout: service === TRANSLATE_SERVICE.BAIDU,
        // Anything that waits on a MODEL gets the long budget; plain machine
        // translators get the shorter one. Built-in AI counts even though it
        // issues no network request: running on-device makes it slower than a
        // round-trip, not faster — `translate()` takes one string at a time
        // (there is no batch API), so a paragraph batch is N sequential-ish
        // inferences, and the first call for a language pair also has to load
        // the model into memory.
        // Baidu may queue behind other tabs to respect the configured QPS.
        timeout: service.startsWith(AI_PREFIX) || service === TRANSLATE_SERVICE.BUILTIN || service === TRANSLATE_SERVICE.BAIDU
            ? AI_REQUEST_TIMEOUT
            : API_REQUEST_TIMEOUT,
    });
    if (!raw) return undefined;
    // sendMessage structured-clones the reply, so the TranslateResult prototype
    // is gone (same trap as Token had). Rebuild real instances — callers set
    // DOM-bearing fields on these afterwards.
    return raw.map((r) =>
        Object.assign(new TranslateResult(r.translatedMappedHtmlText, r.sourceLang, r.score), r),
    );
}

/**
 * Provider-backed language detection, ONE ANSWER PER TEXT (index-aligned).
 *
 * Used by the no-translate-language paragraph filter for the translators that
 * cannot report a per-paragraph source language of their own (Yandex answers
 * per batch, AI providers not at all). Issued concurrently with that
 * translator's request, so it costs latency only when it is the slower of the
 * two.
 *
 * Degrades to an empty array: "we could not tell" must mean "translate it", so
 * a detection outage can never make paragraphs silently disappear. Reported
 * `silent` for the same reason detectTextsLanguage is — the user has nothing to
 * act on, and a real provider failure raises its own bubble.
 */
export async function detectTextsLanguages(
    texts: string[],
    signal?: AbortSignal | null,
): Promise<string[]> {
    if (texts.length === 0) return [];
    try {
        const res = await abortableRequest<{ langs?: string[] }>({
            action: ACTION.DETECT_TEXTS_LANGUAGES,
            abortAction: ACTION.TRANSLATE_TEXTS_ABORT,
            data: { texts },
            signal,
            timeout: API_REQUEST_TIMEOUT,
        });
        return Array.isArray(res?.langs) ? res.langs : [];
    } catch (e) {
        reportRequestError(ERROR_SCOPE.PAGE_TRANSLATE, e, {
            silent: true,
            detail: { phase: "per-paragraph language detection" },
        });
        return [];
    }
}

/**
 * Provider-backed language detection, used when local franc detection is
 * inconclusive. Returns "" when detection is unavailable.
 */
export async function detectTextsLanguage(texts: string[]): Promise<string> {
    try {
        const res = await sendMessageToBackgroundOrThrow(
            { action: ACTION.DETECT_LANGUAGE, data: { texts } },
            // One provider round-trip. NOT the 5s default.
            API_REQUEST_TIMEOUT,
        );
        return res?.lang || "";
    } catch (e) {
        // The one request path that genuinely degrades: local franc detection is
        // the primary and this is only the tie-breaker, so a failure costs the
        // user nothing they could act on. Logged in full, but `silent` — a
        // bubble here would just duplicate the translate error that the same
        // dead endpoint is about to raise.
        reportRequestError(ERROR_SCOPE.PAGE_TRANSLATE, e, {
            silent: true,
            detail: { phase: "language detection" },
        });
        return "";
    }
}
//#endregion
