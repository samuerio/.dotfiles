---
name: show-how-would-do
description: Show how you would implement or approach a task, using the show-me SKILL's visual methods. Chat output by default; write a document file only when explicitly asked.
---

# Show How Would Do

how would you do it? show it with the show-me SKILL.
If anything needs clarification, just ask me directly.

## Output form

Default: show it in the conversation. Do not write any file.

Write a document file only when the user explicitly asked for one, e.g. requests to save the answer as a document, write it to a file, or export it as markdown. Ambiguous asks such as "tidy this up" do not count; stay in the conversation then.

When writing a document:

- If the user gave a path, use it. Otherwise write to `.pi/show/<slug>.md`, deriving a concise kebab-case slug from the topic.
- Do not write or modify any other file.
- All explanatory prose in Simplified Chinese. Headings, paths, module names, identifiers in English.
- Render diagrams as ASCII art inline in the markdown; skip the HTML artifact path of the show-me SKILL.
- Make the document self-contained: motivation, approach, key diagrams. No conversation transcript, no option comparisons unless they change the recommendation.
- State the written path in your reply.
