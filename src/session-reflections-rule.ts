/** Staging file (under .agent/reflections/) for rules not yet folded into the auto-loaded rules file. */
export const PENDING_RULES_FILE = 'pending-rules.md';

const FRONTMATTER = `---
trigger: always_on
description: Durable objective-specific rules extracted from prior agent sessions.
---`;

export const FRONTMATTER_PATTERN = /^---\n[\s\S]*?\n---(?:\n|$)/;

/** Add or replace frontmatter so generated session reflections remain always-on rules. */
export function formatSessionReflectionsRule(content: string): string {
  const normalized = content.replaceAll('\r\n', '\n').trimStart();
  const body = normalized.replace(FRONTMATTER_PATTERN, '').trim();
  return body ? `${FRONTMATTER}\n\n${body}\n` : `${FRONTMATTER}\n`;
}
