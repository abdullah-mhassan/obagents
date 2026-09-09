import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  encodeProjectTag,
  normalizeScope,
  projectMatchClause,
} from "../../src/memory/project-tag.js";

describe("encodeProjectTag", () => {
  it("packs type and project into the compound tag format", () => {
    expect(encodeProjectTag("decision", "/projects/alpha")).toBe("decision,/projects/alpha");
  });
});

describe("normalizeScope", () => {
  it("passes the __global__ sentinel through verbatim", () => {
    expect(normalizeScope("__global__")).toBe("__global__");
  });

  it("collapses trailing-slash and dot-segment spellings of one directory into one scope", () => {
    const base = mkdtempSync(join(tmpdir(), "obagents-scope-"));
    try {
      const realDir = join(base, "proj");
      mkdirSync(realDir);
      expect(normalizeScope(`${realDir}/`)).toBe(normalizeScope(realDir));
      expect(normalizeScope(`${join(realDir, "sub")}/.`)).toBe(
        normalizeScope(join(realDir, "sub")),
      );
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("folds Windows separator styles into one scope, and casing too on win32", () => {
    // Ticket-02 contract: C:\Proj and C:/Proj are one directory. Separator
    // folding is unconditional; lowercasing is win32-only, so the casing half
    // is asserted under a mocked platform following the tests/paths.test.ts
    // precedent.
    expect(normalizeScope("C:\\Proj\\sub")).toBe(normalizeScope("C:/Proj/sub"));

    const originalPlatform = process.platform;
    try {
      Object.defineProperty(process, "platform", {
        value: "win32",
        configurable: true,
      });
      expect(normalizeScope("C:\\Proj")).toBe(normalizeScope("c:/proj"));
      expect(encodeProjectTag("decision", "C:\\Proj")).toBe(
        encodeProjectTag("decision", "c:/proj"),
      );
    } finally {
      Object.defineProperty(process, "platform", {
        value: originalPlatform,
        configurable: true,
      });
    }
  });

  it("merges a symlink alias into its target directory's scope on both write and read paths", () => {
    const base = mkdtempSync(join(tmpdir(), "obagents-alias-"));
    try {
      const realDir = join(base, "real-proj");
      mkdirSync(realDir);
      const aliasDir = join(base, "alias-proj");
      try {
        symlinkSync(realDir, aliasDir);
      } catch {
        // Symlinks unavailable in this environment (e.g. Windows without
        // developer-mode privileges); skip gracefully like the FTS5 guards.
        return;
      }
      // Write side: both spellings encode to the identical packed tag.
      expect(encodeProjectTag("decision", aliasDir)).toBe(encodeProjectTag("decision", realDir));
      // Read side: an identical clause+params pair means the alias spelling
      // matches exactly the rows tagged under the real path.
      expect(projectMatchClause(aliasDir)).toEqual(projectMatchClause(realDir));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("projectMatchClause", () => {
  it("is a no-op when no project is given", () => {
    expect(projectMatchClause(undefined)).toEqual({ clause: "", params: [] });
  });

  it("matches the bare tags column by default with LIKE wildcards escaped", () => {
    const { clause, params } = projectMatchClause("/projects/alpha");
    expect(clause).toBe(
      "AND (tags = ? OR tags LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\')",
    );
    expect(params).toEqual([
      "/projects/alpha",
      "/projects/alpha,%",
      "%,/projects/alpha",
      "%,/projects/alpha,%",
    ]);
  });

  it("qualifies the tags column with the given alias", () => {
    const { clause } = projectMatchClause("/projects/alpha", "e");
    expect(clause).toBe(
      "AND (e.tags = ? OR e.tags LIKE ? ESCAPE '\\' OR e.tags LIKE ? ESCAPE '\\' OR e.tags LIKE ? ESCAPE '\\')",
    );
  });

  it("includes neutral tags when requested", () => {
    const { clause, params } = projectMatchClause("/projects/alpha", "e", true);
    expect(clause).toContain("e.source = 'skill'");
    expect(clause).toContain("OR e.tags LIKE '%,\\_\\_global\\_\\_' ESCAPE '\\'");
    expect(params).toEqual([
      "/projects/alpha",
      "/projects/alpha,%",
      "%,/projects/alpha",
      "%,/projects/alpha,%",
    ]);
  });

  it("escapes LIKE wildcards so `my_project` cannot match `myXproject`", () => {
    const { params } = projectMatchClause("/home/user/my_project");
    expect(params).toEqual([
      "/home/user/my_project",
      "/home/user/my\\_project,%",
      "%,/home/user/my\\_project",
      "%,/home/user/my\\_project,%",
    ]);
  });

  it("keeps the __global__ sentinel on the strict global branch instead of treating it as a path", () => {
    const { clause, params } = projectMatchClause("__global__");
    expect(clause).toContain("IS NULL");
    expect(params).toEqual([]);
  });
});
