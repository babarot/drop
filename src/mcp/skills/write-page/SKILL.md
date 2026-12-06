---
name: write-page
description: Write an HTML page and keep it on drop, or turn something into a page on drop (a report, notes, a table, a diagram, a summary of this conversation). Use when the user asks to put a page or something else on drop, or to write HTML for drop. Not for HTML files the user wants kept only on their machine.
---

# Write a page for drop

drop keeps HTML pages as Sites, each with its versions. A new Site is private: only the user can open it until they publish or share it (the share skill).

## Write the page

- Write one self-contained HTML file, with its CSS and scripts inline and no build step, unless the user has a directory of files to send.
- Take every color from drop's theme variables, with fallbacks, so the page follows drop's light and dark themes and still reads when opened outside drop. Follow references/theme.md and start from its starter template.
- Give the page a `<title>`: drop shows it in the list of Sites. Set `lang` to the language of the content.
- drop serves the page in a sandbox with no origin of its own. Scripts run, but cookies, localStorage, sessionStorage and IndexedDB are not available, and the page cannot call drop. Keep any state in the page or in its URL.
- Prefer inline content to files fetched from other hosts, so the page keeps working on its own.

## Put it on drop

1. Choose a name: short, lowercase words joined by hyphens, saying what the page is. Names are unique; the user and you find the page by it later. If `create_site` says the name is taken by another Site, choose another name; do not send a new version over that Site.
2. If the user named a folder, put the page there; see the folders with `list_folders`. Do not create a folder the user did not ask for.
3. One page written here: call `create_site` with the name and the HTML. A directory: call `create_site` without HTML and send the files with the command it returns.
4. Reply with the page's URL. The user can open it now; others cannot until it is published or shared.

To change the page later, use the change-site skill.
