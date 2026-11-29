/**
 * Decides whether a page can accept Clipio snippet expansion.
 *
 * The content script runs on <all_urls>, so most tabs never contain a field
 * the user can type into. Loading and indexing the whole snippet library in
 * those tabs is wasted work — and, with a storage watcher attached, makes
 * every snippet write parse and deep-compare the library there too.
 *
 * One cheap check at init and one on `focusin` is enough: it covers static
 * fields, autofocused fields, and editors added later by SPAs, without a
 * MutationObserver.
 */

export function isEditableTarget(
  target: EventTarget | Element | null
): boolean {
  if (!(target instanceof Element)) return false;

  if (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement
  ) {
    return !target.disabled && !target.readOnly;
  }

  // `isContentEditable` is inherited, so this also covers a focused child of
  // a contenteditable host (e.g. a <p> inside a rich-text editor).
  return target instanceof HTMLElement && target.isContentEditable;
}

/** Whether the document currently has a focused field the user can type into. */
export function documentHasEditable(doc: Document): boolean {
  return isEditableTarget(doc.activeElement);
}
