---
name: show-how-would-you-do
description: Show how you would implement or approach a task, using the show-me SKILL's visual methods. Writes a markdown document (default .pi/show/<slug>.md) and presents it with the show_markdown tool.
---

# Show How Would You Do

Show how you would do it with the show-me SKILL.
If anything needs clarification, just ask me directly, and wait for my answer before writing the document.

## Output form

Write to `.pi/show/<slug>.md` (concise kebab-case slug from the topic) unless the user gave a path, then present it with the `show_markdown` tool and reply in chat with only a brief summary. Revisions reuse the same path and edit in place.

- All explanatory prose in Simplified Chinese. Headings, paths, module names, identifiers in English.
- Render diagrams as ASCII art inline in the markdown; skip the HTML artifact path of the show-me SKILL.
