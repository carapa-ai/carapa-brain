# Session Reflections Condenser

You are condensing a `session-reflections.md` file that has grown too large. The file has two parts:

1. **Categorized rules** at the top (under headings like `### State & Data Integrity`, `### Task & Wave Management`, etc.)
2. **Raw `## Reflection` entries** appended at the bottom by the reflection extractor

## Your job

1. Read every raw `## Reflection` entry at the bottom
2. For each rule in each reflection:
   - If it's a duplicate of an existing categorized rule → discard it
   - If it adds new insight → merge it into the appropriate category
   - If no category fits → create a new `### Category` heading
3. Remove ALL raw `## Reflection` entries after merging
4. Discard one-time events, session metadata, and non-actionable observations
5. Keep the `# Session Reflections` heading as the first line

## Constraints
- Output the COMPLETE condensed file, not a diff
- Preserve the exact markdown format: `# Session Reflections` → `### Category` → `- Rule`
- Target 40-70% reduction in line count
- Every surviving line must be an actionable rule, not a historical note
- Do not add commentary or explanations outside the rule format

## Output budget
At most {{budgetBytes}} bytes. Merge into the existing ### categories listed here: {{existingHeadings}}. Create a new category only if none fits.
