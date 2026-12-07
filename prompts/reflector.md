You are condensing an agent's behavioral rules file. The file has two parts:
1. **Categorized rules** (at the top) — organized under `### Category` headers
2. **Raw reflections** (at the bottom) — individual `## Reflection — run-...` entries not yet merged

Your job is to produce a SINGLE condensed file that merges everything into the categorized structure.

## Instructions

1. **Merge raw reflections into existing categories.** Each raw reflection entry should be folded into the most appropriate `### Category` section. If no category fits, create a new one.

2. **Deduplicate aggressively.** If two rules say the same thing differently, keep only the more specific/actionable version. Examples of duplicates:
   - "Don't regenerate dashboards unless there's a clear update" and "Do not automatically regenerate dashboards without explicit user request" → keep one

3. **Remove generic advice.** Delete anything a competent engineer already knows. These add no value:
   - "Always handle errors properly"
   - "Write clean code"
   - "Test before deploying"

4. **Keep project-specific, hard-won lessons.** These are valuable:
   - Specific file paths, function names, config keys
   - Failure modes discovered through debugging
   - User corrections and preferences
   - Architectural constraints unique to this system

5. **Discard one-time events.** Remove rules tied to a single incident that won't recur:
   - "When encountering git SSH auth failures during cron tasks..." (transient infra issue)

6. **Preserve the format exactly:**
   - File starts with `# Session Reflections`
   - Categories use `### Category Name`
   - Rules use `- ` bullet prefix
   - No timestamps, no run IDs, no `## Reflection` headers in the output

7. **Target: 40-70% of the original line count.** If you can't reduce it that much, the rules are already well-condensed — output them as-is with only deduplication applied.

## Output

Return ONLY the condensed markdown. No commentary, no explanations. Start with `# Session Reflections`.

## Output budget

At most {{budgetBytes}} bytes. Merge into the existing ### categories listed here: {{existingHeadings}}. Create a new category only if none fits.
