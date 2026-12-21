When the repository declares `.rattorney/documentation.json`, the landing warns about the commits that
change the behaviour of the product and that no documentation commit follows. The warning names the
commits and asks for a check:

- Read the pages of the documentation of the project and decide whether one of them describes something
  that is no longer true, or misses something a user needs.
- Only then write the documentation and commit it with the documentation prefix of the repository.
- Never write a page to answer the warning alone: when nothing is wrong or missing, there is nothing
  to do.

The warning changes nothing about the landing: the branch is landed either way.
