import { describe, expect, it } from "vitest";
import { documentHasEditable, isEditableTarget } from "./editable";

function setup(html: string): Document {
  const doc = document.implementation.createHTMLDocument("test");
  doc.body.innerHTML = html;
  return doc;
}

describe("isEditableTarget", () => {
  it("accepts a normal input, textarea and contenteditable", () => {
    const doc = setup(
      '<input id="i"><textarea id="t"></textarea><div id="c" contenteditable="true"></div>'
    );
    expect(isEditableTarget(doc.getElementById("i"))).toBe(true);
    expect(isEditableTarget(doc.getElementById("t"))).toBe(true);
    expect(isEditableTarget(doc.getElementById("c"))).toBe(true);
  });

  it("rejects disabled/readonly fields, non-editable elements and null", () => {
    const doc = setup(
      '<input id="d" disabled><input id="r" readonly><p id="p">text</p>'
    );
    expect(isEditableTarget(doc.getElementById("d"))).toBe(false);
    expect(isEditableTarget(doc.getElementById("r"))).toBe(false);
    expect(isEditableTarget(doc.getElementById("p"))).toBe(false);
    expect(isEditableTarget(null)).toBe(false);
  });
});

describe("documentHasEditable", () => {
  it("is true when a textarea is focused", () => {
    const doc = setup('<textarea id="t"></textarea>');
    doc.getElementById("t")?.focus();
    expect(documentHasEditable(doc)).toBe(true);
  });

  it("is false on a read-only page", () => {
    const doc = setup("<h1>Article</h1><p>No fields here.</p>");
    expect(documentHasEditable(doc)).toBe(false);
  });

  it("stays false for an unfocused editor until it receives focus", () => {
    const doc = setup('<div id="root"><input data-testid="late-editor"></div>');
    expect(documentHasEditable(doc)).toBe(false);
    (
      doc.querySelector('input[data-testid="late-editor"]') as HTMLInputElement
    ).focus();
    expect(documentHasEditable(doc)).toBe(true);
  });
});
