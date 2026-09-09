import { describe, it, expect } from "vitest";
import { createDiffCommand } from "../../src/commands/diff.js";

describe("diff command help", () => {
  it("documents drift semantics, exit code, and the --fix contract", () => {
    const help = createDiffCommand().helpInformation();
    expect(help).toContain("drift");
    expect(help).toContain("in-sync");
    expect(help).toContain("out of sync");
    expect(help).toContain("--fix");
    expect(help).toContain("Re-link any drifted or missing targets");
  });
});
