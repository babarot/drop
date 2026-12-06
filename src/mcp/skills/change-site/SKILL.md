---
name: change-site
description: Change a Site already on drop, such as editing its page, adding or removing files, or undoing a change by going back to an earlier version. Use when the user asks to fix, update, edit or roll back a page or Site on drop.
---

# Change a Site on drop

A change you send (new content, or files removed) makes a new version on top of the version it started from (its base). drop refuses it when its base is no longer the newest version, so it never overwrites a version saved in the meantime, by the user in the admin app or by another session. Restoring an older version is the exception: it has no base (see Undo a change).

## Find the Site

- If you made or opened it earlier in this conversation, use that Site.
- Otherwise search with `search_sites` by words in its title or name. If several match, ask the user which one.

## Make the change

1. Get the current version and its content.
   - Only the main page will change: `get_site` gives the version and the file paths; `read_file` gives the page.
   - Any other file will be added or changed: `download_site` gives the version and a command to fetch every file.
2. Make the whole change, then send it once, with the version from step 1 as base.
   - Only the main page changed: `upload_site` with the new HTML. The Site's other files stay.
   - Other files added or changed: `upload_site` without HTML, and send the whole directory you downloaded, with your changes, using the command it returns. A directory replaces all of the Site's files: a file missing from it is gone from the new version.
   - Files to remove: `delete_files`.
3. If drop refuses the change because a newer version exists, start again from step 1 and redo the change on top of the newer version. Never send your old content again over the newer version.

drop keeps only a limited number of versions of a Site, and each change pushes the oldest out. Put related edits into one change rather than many small ones.

## Undo a change

- `list_versions` shows the versions with their titles and dates; `read_file` with a version shows an older page.
- `restore_version` adds the content of an older version as a new version. Nothing is overwritten, so a restore can itself be undone.
- A restore has no base, so it is not refused when someone saved a version in the meantime. Call `list_versions` right before, check that the newest version is the one you expect, and always name the version to restore. Do not rely on the default (the one before the current), which would drop a version the user saved a moment ago.
