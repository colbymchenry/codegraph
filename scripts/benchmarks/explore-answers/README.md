# The explore-answer sweep

Does a change to what `codegraph_explore` returns lose anything it returned before, in any
language, framework, router or bridge the README lists?

The unit tests cannot answer that. The first version of the answer sized to the symbols a query
names passed all of them and had lost a named definition in 173 of 1,033 questions, 92 of which
came back as "No relevant code found": class names with a digit in them, C enum members, Go's
exported functions, a Scala `object`. Every loss was in a shape nobody had thought to test. This
sweep asks a released build and the changed build the same questions about a project for every
README row, and about any real repositories you give it, and compares the answers.

Run it before releasing a change to explore's search, ranking, budget or rendering.

## Steps

```bash
# 1. The release to compare with, built beside this checkout.
git worktree add --detach ../baseline v1.6.5
(cd ../baseline && npm ci && npm run build:kernel && npm run build)
npm run build

# 2. A project for every README row (17 kernel languages by about 21 shapes, and 96 other
#    languages, frameworks, routers and bridges), small enough to index in seconds.
BENCH_WRITE=/tmp/sweep/proj/kernel node scripts/benchmarks/large-files/kernel-languages.mjs dist 0.03
BENCH_WRITE=/tmp/sweep/proj/other node scripts/benchmarks/large-files/other-languages.mjs dist 0.03
#    Real code finds what generated code cannot (which files an answer admits, session
#    memory): copy two or three repositories into /tmp/sweep/proj/real/<name>.

# 3. Index everything with the RELEASE and choose the questions from each project's own symbols.
node scripts/benchmarks/explore-answers/prepare.mjs ../baseline/dist /tmp/sweep/proj /tmp/sweep/work

# 4. Ask each build. An arm is a name for one build under one setting.
node scripts/benchmarks/explore-answers/ask.mjs ../baseline/dist /tmp/sweep/work old
node scripts/benchmarks/explore-answers/ask.mjs dist /tmp/sweep/work new
CODEGRAPH_EXPLORE_NAMED_SIZING=0 node scripts/benchmarks/explore-answers/ask.mjs dist /tmp/sweep/work new-off
CODEGRAPH_EXPLORE_MAX_CHARS=8000 node scripts/benchmarks/explore-answers/ask.mjs dist /tmp/sweep/work new-cap

# 5. Compare.
ARM=new node scripts/benchmarks/explore-answers/compare.mjs /tmp/sweep/work --lost --rows
```

About ten minutes on a laptop with three real repositories; no model is called.

## The questions

For each project, from names its own index holds (written like code, defined one to three
times, spread over the project): two names; three names in a sentence; two names and a
lowercase function name; eight names; nine names (past the cap on names, so the general
answer); one name; one name and one the index does not have; two plain lowercase words; and a
question in prose. A real repository is asked 24 such sets.

## Reading the result

- **A** must be identical for every question: the switch that turns a change off has to restore
  the release's answer exactly.
- **B** must be identical: a question the change does not claim is not its business.
- **C** is the point. "Questions where a definition the release showed is gone" must be 0, and
  so must "No relevant code found" beyond the release's own count. A question word that is also
  a symbol (a function named `use` in "how does A use B") is counted apart: it is not asked for.
- `--lost` lists every loss with its query; `--rows` gives each README row its own line.

"Shown" is the first line of the definition appearing in the answer. It is a floor, not a
judgement of the answer: it cannot see a body that was cut short, or an answer that is longer
than it needs to be. The mean lengths are there for that.

## What it does not measure

Whether an agent does better with the new answers. That is the agent comparison in
`docs/AGENTS.md` (`scripts/agent-eval/`), which runs a model and costs accordingly.
