When the repository declares `.rattorney/documentation.json`, the landing warns about the commits that
change the behaviour of the product and that no documentation commit follows, and also warns when
those commits change source files inside a project containing `rizzdeck/rizzdeck.json` without
updating its `rizzdeck/` (even if a documentation commit was included). The warning names the
commits or affected rizzdecks and asks for a check:

- Read the pages of the documentation of the project and decide whether one of them describes something
  that is no longer true, or misses something a user needs.
- When a touched project contains `rizzdeck/rizzdeck.json`, check whether any slice or trigger in
  `rizzdeck/` is outdated or incomplete; if so, update it (and recompile when compiled outputs are
  committed).
- Only then write the documentation and commit it with the documentation prefix of the repository
  (and commit `rizzdeck/` changes without the documentation prefix).
- Never write a page or rizzdeck edit to answer the warning alone: when nothing is wrong or missing,
  there is nothing to do.

The warning changes nothing about the landing: the branch is landed either way.
