// The signature in the composer: a click beside the text never lands in it, and choosing another
// sender replaces it only while nobody changed it.
import { createNodeFromContent } from "@tiptap/core";
import type { Editor } from "@tiptap/core";
import type { Fragment, Node } from "@tiptap/pm/model";
import { Selection, TextSelection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { signatureBlock } from "@/web/inbox/lib/html";

/** How far beside a letter a click still means the letter. */
const NEAR = 6;

function findSignature(doc: Node): { from: number; node: Node } | undefined {
  let found: { from: number; node: Node } | undefined;
  doc.forEach((node, from) => {
    if (node.type.name === "signature") {
      found ??= { from, node };
    }
  });
  return found;
}

function isOnText(element: Element, x: number, y: number): boolean {
  const range = document.createRange();
  range.selectNodeContents(element);
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  let isHit = false;
  while (!isHit && walker.nextNode()) {
    range.selectNodeContents(walker.currentNode);
    isHit = [...range.getClientRects()].some(
      (box) =>
        x >= box.left - NEAR && x <= box.right + NEAR && y >= box.top - 1 && y <= box.bottom + 1,
    );
  }
  return isHit;
}

/** Whether nothing is written where the click landed, from the signature's upper edge down. */
function isBlank(signature: Element, x: number, y: number): boolean {
  const above = signature.previousElementSibling?.getBoundingClientRect().bottom ?? -Infinity;
  if (y <= above) {
    return false;
  }
  if (y <= signature.getBoundingClientRect().bottom) {
    return !isOnText(signature, x, y);
  }
  const blocks = [...(signature.parentElement?.children ?? [])];
  const block = blocks.slice(blocks.indexOf(signature) + 1).find((item) => {
    const box = item.getBoundingClientRect();
    return y >= box.top && y <= box.bottom;
  });
  return !block?.textContent?.trim();
}

/** A click or tap in the empty part of the message puts the caret at the end of what one writes. */
export function writeAboveSignature(view: EditorView, event: MouseEvent): void {
  const found = findSignature(view.state.doc);
  const element = view.dom.querySelector(":scope > [data-signature]");
  if (
    !found ||
    !element ||
    !view.editable ||
    !(document.getSelection()?.isCollapsed ?? true) ||
    !isBlank(element, event.clientX, event.clientY)
  ) {
    return;
  }
  const { tr, schema } = view.state;
  const paragraph = schema.nodes["paragraph"];
  const end = Selection.findFrom(tr.doc.resolve(found.from), -1, true);
  if (end) {
    tr.setSelection(end);
  } else if (paragraph) {
    tr.insert(found.from, paragraph.create());
    tr.setSelection(TextSelection.create(tr.doc, found.from + 1));
  }
  view.dispatch(tr.scrollIntoView());
  view.focus();
}

/** The words with their formatting. Saving changes the markup around them, not these. */
function wording(content: Node | Fragment): string {
  const parts: Array<unknown> = [];
  content.descendants((node) => {
    if (node.isText) {
      parts.push([
        node.text,
        node.marks.map((mark) => `${mark.type.name} ${String(mark.attrs["href"] ?? "")}`),
      ]);
    }
  });
  return JSON.stringify(parts);
}

/** Where a signature belongs in a message without one: above the quoted mail, or at the end. */
function signaturePlace(doc: Node): number {
  let place: number | undefined;
  let before = 0;
  doc.forEach((node, offset) => {
    if (node.type.name === "blockquote") {
      place ??= before;
    } else if (node.textContent.startsWith("---------- Forwarded message")) {
      place ??= offset;
    }
    before = node.textContent.endsWith("wrote:") ? offset : offset + node.nodeSize;
  });
  return place ?? doc.content.size;
}

/**
 * Puts another sender's signature in place of the previous one. One that was edited stays, and the
 * answer is false; one that was deleted doesn't come back.
 */
export function replaceSignature(editor: Editor, previous: string, next: string): boolean {
  const { doc } = editor.state;
  const found = findSignature(doc);
  const block = signatureBlock(next);
  const old = signatureBlock(previous);
  if (!found) {
    if (!old && block) {
      editor.commands.insertContentAt(signaturePlace(doc), block, { updateSelection: false });
    }
    return true;
  }
  if (wording(found.node) !== wording(createNodeFromContent(old, editor.schema))) {
    return false;
  }
  const range = { from: found.from, to: found.from + found.node.nodeSize };
  editor.commands.insertContentAt(range, block || "<p></p>", { updateSelection: false });
  return true;
}
