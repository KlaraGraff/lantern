# Lantern docs

Docs come in three layers. Which layer a file is in decides whether you may act on it.

| Layer | What it is | Where | Act on it? |
| --- | --- | --- | --- |
| **Current** | What the code does now, and the rules it follows | `AGENTS.md`, `CLAUDE.md`, `docs/arch/`, `docs/design/` (the interface, motion and copy specs), `docs/guide/`, and the READMEs beside code (`harness/README.md`, `scripts/perf/README.md`, `public/foliate-js/LANTERN.md`) | **Yes.** Checked by `npm run check:docs`: paths must exist, generated tables must match the code. If one is wrong, fix it in the same change. |
| **In progress** | Plans, specs and roadmaps for work not finished | `docs/impls/`, `docs/features/`, `docs/roadmap/` (each directory's README lists what is still open) | As a plan. Where it disagrees with the code, the code and the current docs win; say so in the plan. |
| **History** | Shipped plans, audits, reviews, acceptance and test records | every `archive/` directory, `docs/reviews/`, `docs/audits/`, `docs/testing/` | **No.** Each archived file opens with 「历史记录，不要据此改代码」. Read it for why something was done; never change code because of it. |

Start from the routing table at the top of [`AGENTS.md`](../AGENTS.md): it says which current doc to read before changing what. The directory map is [`arch/map.md`](arch/map.md); every check and how to satisfy it is in [`guide/checks.md`](guide/checks.md).

## Moving a doc into history

```
node scripts/archive-doc.mjs docs/impls/some-plan.md docs/impls/some-plan-mockup.html
```

It moves the file into its directory's `archive/`, puts the history banner on top, and repoints every link and code comment that named it. It never deletes and never edits the body. A file in `docs/reviews/`, `docs/audits/` or `docs/testing/` goes to that directory's `archive/` the same way.

When a plan ships, the rules it settled move into a current doc (the design spec, the map, a guide) and the plan itself is archived. A rule that lives only in an archived plan is a rule nobody will follow.

## When code changes and a doc must follow

`scripts/doc-drift.json` pairs code with the current doc that explains it. A pull request (or a commit pushed to `main`) that changes the code without the doc fails `Docs guard`. If the doc is still right, say why in the PR description or the commit message:

```
Docs-Unchanged: <rule id> — <why the doc is still accurate>
```
