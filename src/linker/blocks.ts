/**
 * Canonical marker/block module for OB Agents linker content.
 *
 * All marker formatting, detection, injection, and removal for linked-agent
 * blocks (plus legacy hive blocks) lives here. Engines, mappers and tests
 * import from this module; there are no secondary shims.
 */
import { OBAGENTS_END_MARKER, OBAGENTS_START_PREFIX } from "../utils/constants.js";

const START_REGEX = /<!--\s*obagents:start[^>]*?-->(?:\r?\n)?/i;
const END_REGEX = /<!--\s*obagents:end\s*-->(?:\r?\n)?/i;
const BLOCK_REGEX = /<!--\s*obagents:start[^>]*?-->[\s\S]*?<!--\s*obagents:end\s*-->(?:\r?\n)?/i;

function blockRegexFor(agentName?: string): RegExp {
  if (!agentName) return BLOCK_REGEX;
  const escaped = agentName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    `<!--\\s*obagents:start[^>]*?agent="${escaped}"[^>]*?-->[\\s\\S]*?<!--\\s*obagents:end\\s*-->(?:\\r?\\n)?`,
    "i",
  );
}

function countNewlines(run: string): number {
  const matches = run.match(/\n/g);
  return matches ? matches.length : 0;
}

function fileEol(content: string): "\r\n" | "\n" {
  return content.includes("\r\n") ? "\r\n" : "\n";
}

function asGlobal(pattern: RegExp): RegExp {
  if (pattern.flags.includes("g")) {
    return pattern;
  }
  return new RegExp(pattern.source, `${pattern.flags}g`);
}

/**
 * Joins the pieces left after cutting out block matches, normalizing ONLY the
 * seams where a block was removed:
 * - a seam spanning leftover blank runs on both sides is capped at one blank
 *   line (blank runs wholly inside a kept piece are never touched);
 * - leading blank runs left behind by a block at byte 0 are dropped;
 * - the trailing newline state of the original content is preserved exactly
 *   (present stays present with the file's own line ending, absent stays
 *   absent), so unrelated bytes — interior blanks, indentation, CRLF endings —
 *   survive byte-identically.
 */
function joinAfterRemoval(parts: string[], original: string): string {
  if (parts.length <= 1) {
    return original;
  }
  const eol = fileEol(original);
  let out = parts[0] ?? "";
  for (let i = 1; i < parts.length; i++) {
    const next = parts[i] ?? "";
    if (out === "") {
      out = next.replace(/^(?:[ \t]*\r?\n)+/, "");
    } else if (next === "") {
      // Block at end of file (or gap between consecutive blocks): keep the
      // head; the trailing fixup below restores a single newline.
    } else {
      const trailing = /(?:[ \t]*\r?\n)+$/.exec(out);
      const leading = /^(?:[ \t]*\r?\n)+/.exec(next);
      if (trailing && leading) {
        const keep = Math.min(countNewlines(trailing[0] + leading[0]), 2);
        out =
          out.slice(0, out.length - trailing[0].length) +
          eol.repeat(keep) +
          next.slice(leading[0].length);
      } else {
        out += next;
      }
    }
  }
  if (out === "") {
    return /\r?\n$/.test(original) ? eol : "";
  }
  if (/\r?\n$/.test(original)) {
    return out.replace(/(?:[ \t]*\r?\n)+$/, eol);
  }
  return out.replace(/(?:[ \t]*\r?\n)+$/, "");
}

function blockStartTag(block: string): string {
  return /<!--\s*obagents:start[^>]*?-->/.exec(block)?.[0] ?? "";
}

function firstLegacyBlock(content: string): { index: number; length: number } | null {
  const regex = new RegExp(BLOCK_REGEX.source, "gi");
  let match: RegExpExecArray | null;
  while ((match = regex.exec(content)) !== null) {
    const agentAttr = /agent="([^"]*)"/i.exec(blockStartTag(match[0]));
    if (!agentAttr || agentAttr[1] === "hive") {
      return { index: match.index, length: match[0].length };
    }
  }
  return null;
}

export function buildStartMarker(agentName: string, generatedIso = new Date().toISOString()): string {
  return `<!-- obagents:start agent="${agentName}" generated="${generatedIso}" -->`;
}

export function buildEndMarker(): string {
  return OBAGENTS_END_MARKER;
}

export function buildBlock(content: string, agentName: string, generatedIso?: string): string {
  return `${buildStartMarker(agentName, generatedIso)}\n${content.trim()}\n${buildEndMarker()}`;
}

export function hasBlock(fileContent: string, agentName?: string): boolean {
  return blockRegexFor(agentName).test(fileContent);
}

export function hasLegacyBlock(fileContent: string): boolean {
  return firstLegacyBlock(fileContent) !== null;
}

export function hasAgentScopedBlock(fileContent: string): boolean {
  const regex = new RegExp(BLOCK_REGEX.source, "gi");
  let match: RegExpExecArray | null;
  while ((match = regex.exec(fileContent)) !== null) {
    const agentAttr = /agent="([^"]*)"/i.exec(blockStartTag(match[0]));
    if (agentAttr && agentAttr[1] !== "hive") {
      return true;
    }
  }
  return false;
}

export function removeLegacyBlock(existingContent: string): string {
  const found = firstLegacyBlock(existingContent);
  if (!found) {
    return existingContent;
  }
  return joinAfterRemoval(
    [
      existingContent.slice(0, found.index),
      existingContent.slice(found.index + found.length),
    ],
    existingContent,
  );
}

export function injectBlock(existingContent: string, block: string, agentName?: string): string {
  const trimmed = existingContent.replace(/\s+$/, "");
  // Replace ALL blocks for this agent (global flag): duplicated markers,
  // user-edited copies, and mixed legacy+scoped blocks must never leave stale
  // duplicates behind — exactly one canonical block survives.
  if (hasBlock(existingContent, agentName)) {
    const regex = new RegExp(blockRegexFor(agentName).source, "gi");
    return existingContent.replace(regex, () => block + "\n");
  }
  const legacy = firstLegacyBlock(existingContent);
  if (legacy) {
    return (
      existingContent.slice(0, legacy.index) +
      block +
      "\n" +
      existingContent.slice(legacy.index + legacy.length)
    );
  }
  if (trimmed.length === 0) {
    return block + "\n";
  }
  return `${trimmed}\n\n${block}\n`;
}

export function removeBlock(existingContent: string, agentName?: string): string {
  const regex = asGlobal(blockRegexFor(agentName));
  return joinAfterRemoval(existingContent.split(regex), existingContent);
}

export function extractBlockContent(fileContent: string, agentName?: string): string | null {
  const match = blockRegexFor(agentName).exec(fileContent);
  if (!match) return null;
  const block = match[0];
  const inner = block.replace(START_REGEX, "").replace(END_REGEX, "");
  return inner.trim();
}

export function isStartMarker(line: string): boolean {
  return line.trim().startsWith(OBAGENTS_START_PREFIX);
}

export function isEndMarker(line: string): boolean {
  return END_REGEX.test(line);
}
