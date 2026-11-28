# Changesets

Each file here is a release note waiting for the next version: which bump it needs (`patch`, `minor`,
`major`) and one line for the changelog. Add one in any PR that changes what users get, with
`npx changeset` or by writing `.changeset/<short-name>.md`:

```md
---
"utm-mcp": patch
---

Say what changed for users, in one sentence.
```

When it reaches `main`, the Release workflow opens a "Version Packages" PR that turns the pending files
into a version bump and a `CHANGELOG.md` entry. Merging that PR publishes. See "Releasing" in the README.
