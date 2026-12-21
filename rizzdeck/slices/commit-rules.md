**Always pass the paths.** The approval covers the paths it names, not the whole index - that keeps the
work of another session, staged in the same clone, out of the commit. A change after the approval is
caught, because the approval holds the tree.

**Always pass the message.** A bare `git commit` opens an editor that fails after the hook has spent the
approval; the next attempt is then refused with "There is no approval for this commit".

Never bypass the hooks: `--no-verify` is not an option, and a refusal is not a reason to commit without
the approval.
