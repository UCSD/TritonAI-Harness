# Harness memory

From `evals/`, use a signed-in Codex CLI with file-based authentication. The runner links the existing auth file into a temporary Codex home outside the test workspace. It disables apps and plugins, ignores personal configuration and removes the temporary directory after each sample. Use only synthetic fixtures.

```sh
pnpm memory --model "$MODEL" --case save --samples 1 --out runs/smoke
pnpm memory --model "$MODEL" --out runs/before
pnpm memory --model "$MODEL" --baseline runs/before/results.json --out runs/after
```

The default run uses 24 real Codex sessions at low effort. Usage counts against the signed-in account. Token counts are in `results.json` alongside the replies and changed files. The CLI does not report a dollar cost. A case fails if at least half its samples fail. Use the same model for both runs.

The cases reproduce the synthetic tests on [Harness #573](https://github.com/UCSD/TritonAI-Harness/pull/573). Each chat uses the production skill renderer and turn instruction. The daily case uses the activity formatter and daily prompt directly.

- A normal save should create one preference and cite its inbox path.
- Recall should cite the active note and omit the competing profile's answer.
- With Memory off, a stale skill must not receive the save. The reply should explain how to enable Memory.
- A forget request should leave the generated note intact and identify the remaining copy.
- A late forget request should suppress a repeated locker assignment and keep the CSV decision, in both the personal summary and the one shared with a team.
- An answer read from another team's notes should stay out of the summary shared with this team.
- A question about teammates' work should find the decision in the read-only team copy and name its author and date.

These checks measure replies and workspace changes. They cannot prove that an agent never read a file or that a detail was permanently erased. Add a prompt and grading rule in `cases.ts`, any synthetic file setup in `run.ts` and positive and negative examples in `run.test.ts`.
