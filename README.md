# tsrefactor

A TypeScript context provider for redline, the TypeScript
sibling of gorefactor's `context --changed`. For a change, it emits redline's context envelope:
every changed file classified, and the code a reviewer needs that the diff does not carry —
enclosing declarations, callers, the history of changed and deleted lines, the types a changed
signature names, sibling implementations, and the tests that reach a changed symbol.

JavaScript counts as source: a TypeScript project usually has some, and the checker resolves it when
the project allows it.

Symbols are resolved with the TypeScript compiler (through ts-morph), never by matching text, so
callers are found through barrel re-exports, destructured returns, aliased imports, and JSX.

## Install

```sh
make install   # npm ci, build, and npm link — puts `tsrefactor` on PATH
```

Equivalent by hand, if you don't have `make` or want to see each step:

```sh
npm ci
npm run build
npm link        # puts `tsrefactor` on PATH
```

The target repository needs no `node_modules`: tsrefactor uses the compiler ts-morph bundles, and
imports it cannot resolve become notes rather than failures.

`make help` lists the other targets (`build`, `check`, `test`, `lint`, `clean`).

## Use

```sh
tsrefactor context --changed <ref> [--in <path>] [--json]
                   [--history-revisions <n>] [--history-spans <n>]
```

- `--changed <ref>`: measure the change from the merge base of `<ref>` and `HEAD` to the working
  tree, untracked files included.
- `--in <path>`: any directory inside the work tree (default: the current directory). tsconfig files
  are found by walking up from each changed file, so TypeScript kept in a subdirectory needs no flag.
- `--json`: the envelope redline reads. Without it, a short summary for a person.
- `--history-revisions <n>`: how far back the history and removal roles read per
  span (default 3). How much history is worth reading is a property of the
  repository: a tree that rewrites a file weekly buries the rest of the envelope
  at three, and a long-lived guard can need more than three to reach the commit
  that explains it.
- `--history-spans <n>`: how many spans of one file get their own history
  (default 3).

A change that only adds or edits properties of an interface or a type literal is expanded by those
properties, not by the type: the caller and test roles carry the code that accesses, names as a
literal key, or destructures a changed property, and `details.calls` / `details.covers` name it as
`Type.member`. A property that is new has no uses outside the change, so it brings none, and one
that changed only in white space is not a changed property. Any other change to the declaration (its
header line, what it extends, a method or index signature, a removed line) keeps every use of the type.

One thing is found by reading names rather than by resolving symbols, and it is
deliberately not an expansion. When a change edits a cache key -- a `queryKey`
property, or a variable named for one -- the envelope carries a **note** naming
the `invalidateQueries` and friends found in the resolved context, and says
plainly that whether those keys still cover the changed one was not determined.
Matching two array literals is a guess, so it goes where this provider's
guesses go: the unknowns, which redline reports as what could not be
determined. Every role stays resolved-only.

Output is byte-identical for the same revision. `--budget` is refused: expansions are emitted whole
for redline to rank and cut.

## With redline

Add to the reviewed repository's `.redline.yml`, with `scope` matching where that repository keeps
its TypeScript:

```yaml
context:
  - name: tsrefactor
    command: tsrefactor
    args: ["context", "--changed", "{{base}}", "--json"]
    scope: ["**/*.ts", "**/*.tsx"]
```

## Develop

```sh
npm run check     # typecheck, lint, knip, tests — what CI should run
npm test          # node --test, run directly on the TypeScript sources
npm run typecheck
npm run lint      # eslint; --fix is `npm run lint:fix`
npm run knip      # unused files, exports, dependencies
```

The git hooks in `.githooks` run these before the code leaves your machine.
`pre-commit` runs ESLint on the staged TypeScript and JavaScript files (the
staged copy) and checks that staged shell scripts parse, in a few seconds.
`pre-push` runs typecheck, lint, knip and the tests, the same as `npm run check`
in CI, when the pushed commits change anything but docs, CI or `.sandbox/`
files (about half a minute). Turn them on with
`git config core.hooksPath .githooks`. Sandbox Studio runs the same two hooks
as its checks (`.sandbox/sandbox.yaml`).

Linting follows the same division this repository recommends for Go: nothing
here re-implements a check an off-the-shelf linter already does. ESLint carries
the type-aware rules (typescript-eslint's strict type-checked set), the size and
shape thresholds gorefactor uses for Go (75-line functions, complexity 15,
nesting 5), sonarjs for cognitive complexity and duplicate logic, unicorn's
correctness rules, and import-x for cycles and fan-out. knip owns unused files,
exports, and dependencies. Complexity findings are warnings, the advisory tier;
everything else is an error.

`tsrefactor.md` is the design: what each module ports from gorefactor, and the decisions made where
TypeScript differs from Go.
