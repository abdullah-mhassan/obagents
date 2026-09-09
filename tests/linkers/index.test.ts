import { describe, it, expect } from "vitest";
import {
  TargetAdapterEngine,
  buildStartMarker,
  buildEndMarker,
  hasBlock,
  extractBlockContent,
  unifiedDiff,
} from "../../src/linker/index.js";

describe("canonical linker import surface", () => {
  it("exposes the engine, block helpers and diff utilities in one module", () => {
    expect(TargetAdapterEngine).toBeTypeOf("function");
    expect(buildStartMarker("alice").startsWith("<!-- obagents:start")).toBe(true);
    expect(buildEndMarker()).toBe("<!-- obagents:end -->");
    expect(hasBlock("")).toBe(false);
    expect(extractBlockContent("")).toBeNull();
    expect(unifiedDiff("a\nb", "a\nc")).toContain("+ c");
  });
});
