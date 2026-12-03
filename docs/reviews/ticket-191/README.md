# Ticket #191 · Skills

The space toolbar opens the Skills inventory. Its sparkle icon replaces the sidebar accordion. Shared skills are available to every harness. Native rows show the caller's source and the state of any shared copy. Plugins and system skills can be read and copied into a space.

The detail page gives the selected file the main canvas and closes its file tree on narrow screens. Text saves compare the original content and keep the draft if the file changed on disk. Shared text changes have revision history. A writable native source can undo its last text save within the open editor.

## Screenshots

| View | Inventory | Detail |
| --- | --- | --- |
| Desktop, light | ![Skills inventory](desktop-light-list.png) | ![Skill editor](desktop-light-detail.png) |
| Desktop, dark | ![Skills inventory](desktop-dark-list.png) | ![Skill editor](desktop-dark-detail.png) |
| Phone, light | ![Skills inventory](phone-light-list.png) | ![Skill editor](phone-light-detail.png) |
| Phone, dark | ![Skills inventory](phone-dark-list.png) | ![Skill editor](phone-dark-detail.png) |

The browser fixture uses the real toolbar, Skills page, file tree and editor with fictional tool responses. It checks harness filtering, the rich Markdown table, code block and link, edits in both modes, the frontmatter form, reference validation, creating a reference file, and horizontal layout in both themes. It makes no external authentication calls.

To reproduce, start Vite in `apps/ui`, then run:

```sh
node apps/ui/e2e/skills.spec.ts --base http://127.0.0.1:7419 --shots docs/reviews/ticket-191 --chromium /usr/bin/chromium
```
