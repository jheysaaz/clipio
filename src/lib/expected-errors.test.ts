import { describe, expect, it } from "vitest";

import { isExpectedShutdownError } from "./expected-errors";

describe("isExpectedShutdownError", () => {
  it("recognises the browser-shutdown error from the Sentry report", () => {
    expect(
      isExpectedShutdownError(new Error("The browser is shutting down."))
    ).toBe(true);
  });

  it("recognises a context invalidation during an extension reload", () => {
    expect(
      isExpectedShutdownError(new Error("Extension context invalidated."))
    ).toBe(true);
  });

  it("handles the runtime.lastError form", () => {
    expect(
      isExpectedShutdownError(
        new Error("Unchecked runtime.lastError: The browser is shutting down.")
      )
    ).toBe(true);
  });

  it("normalises case, surrounding space and trailing punctuation", () => {
    expect(
      isExpectedShutdownError(new Error("  THE BROWSER IS SHUTTING DOWN  "))
    ).toBe(true);
  });

  it("does not ignore a real storage failure", () => {
    expect(isExpectedShutdownError(new Error("Storage quota exceeded"))).toBe(
      false
    );
  });

  it("does not ignore an error that only mentions shutdown in passing", () => {
    expect(
      isExpectedShutdownError(
        new Error("Failed to save: the browser is shutting down was unexpected")
      )
    ).toBe(false);
  });

  it("does not ignore values that are not Errors", () => {
    expect(isExpectedShutdownError(undefined)).toBe(false);
    expect(isExpectedShutdownError(null)).toBe(false);
    expect(isExpectedShutdownError(42)).toBe(false);
    expect(
      isExpectedShutdownError({ message: "The browser is shutting down." })
    ).toBe(false);
  });
});
