import { describe, it, expect } from "vitest";
import { GLOBAL_PROJECT_TAG } from "../../src/utils/constants.js";
import { toScope } from "../../src/memory/project-tag.js";

describe("toScope", () => {
  it("maps an omitted project to the Global Scope sentinel", () => {
    expect(toScope(undefined)).toBe(GLOBAL_PROJECT_TAG);
  });

  it("passes a concrete project through verbatim — normalization is not this helper's job", () => {
    // Normalization lives inside the encodeProjectTag/projectMatchClause choke
    // points; toScope only encodes the containment decision, so a non-normalized
    // spelling must arrive at those choke points untouched.
    expect(toScope("/projects/Alpha/")).toBe("/projects/Alpha/");
    expect(toScope("")).toBe("");
  });
});
