# Hidden acceptance cases

Cases a person wrote, that the coding agent never sees. Only counts and case numbers leave the factory.

```
acceptance/<repo key>/_always/        cases for every task on the repository
acceptance/<repo key>/<TASK-ID>/      cases for one task, for example acceptance/frontend/WEB-123/
    001.json, 002.json                journeys (see README.md, "Black-box journeys and hidden acceptance")
    overlay/<path in the repository>  test files, run by name with the profile's `testFiles` command
```

Write a case so that it fails on today's code and passes when the task is done. Use invented values only.

To keep the cases out of this repository, put this tree in a private repository and point `FACTORY_ACCEPTANCE_DIR` or
`--acceptance` at its checkout. A worked example is in `examples/acceptance/`.
