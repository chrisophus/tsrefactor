import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { build } from "../src/build.ts";
import { validate, type Envelope, type Expansion } from "../src/envelope.ts";
import { fixtureRepo, git, removeFile, writeFile } from "./helpers.ts";

// baseFiles is a small project kept under web/ behind a solution-style
// tsconfig, the layout that defeats a loader looking only at the root.
const baseFiles: Record<string, string> = {
  "web/tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./tsconfig.app.json" }] }, null, 2) + "\n",
  "web/tsconfig.app.json":
    JSON.stringify(
      {
        compilerOptions: {
          strict: true,
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          skipLibCheck: true,
          noEmit: true,
        },
        include: ["src"],
      },
      null,
      2,
    ) + "\n",
  "web/src/money.ts": "export type Money = number;\n",
  "web/src/store.ts": `// Copyright header, separated by a blank line.

import type { Money } from "./money";

/** Store counts the records it was given. */
export class Store {
  private n = 0;

  /** insert stores a record. */
  insert(cents: Money): number {
    this.n++;
    return this.n;
  }

  size(): number {
    return this.n;
  }
}

// total sums a bill.
export const total = (cents: Money): Money => cents;

function helper(): void {}
`,
  "README.md": "# fixture\n",
};

// edit replaces text in the working-tree copy, so successive edits accumulate.
function edit(dir: string, rel: string, from: string, to: string): void {
  const content = readFileSync(join(dir, rel), "utf8");
  assert.ok(content.includes(from), `fixture ${rel} lacks ${JSON.stringify(from)}`);
  writeFile(dir, rel, content.replace(from, to));
}

function run(t: TestContext, mutate: (dir: string) => void): Envelope {
  const dir = fixtureRepo(t, baseFiles);
  mutate(dir);
  const env = build({ root: dir, baseRef: "HEAD", version: "0.0.0-test" });
  assert.equal(validate(env), undefined);
  return env;
}

const role = (env: Envelope, r: string): Expansion[] => (env.expansions ?? []).filter((e) => e.role === r);

test("a hunk inside a method and a function resolves to exactly those declarations", (t) => {
  const env = run(t, (dir) => {
    edit(dir, "web/src/store.ts", "    this.n++;", "    this.n += 1;");
    edit(dir, "web/src/store.ts", "=> cents;", "=> Math.max(cents, 0);");
  });

  assert.deepEqual(env.files, [{ path: "web/src/store.ts", class: "source", symbols: ["Store.insert", "total"] }]);
  const enclosing = role(env, "enclosing");
  assert.deepEqual(
    enclosing.map((e) => [e.symbol, e.startLine, e.endLine, e.priority]),
    [
      ["Store.insert", 9, 13, 81],
      ["total", 20, 21, 81],
    ],
  );
  const [insert, total] = enclosing;
  assert.equal(insert!.scope, "web/src/store.ts:Store.insert");
  assert.equal(insert!.content, "  /** insert stores a record. */\n  insert(cents: Money): number {\n    this.n += 1;\n    return this.n;\n  }\n");
  assert.deepEqual(insert!.details, { kind: "method", exported: "true", changedLines: "1", container: "Store" });
  assert.equal(total!.content, "// total sums a bill.\nexport const total = (cents: Money): Money => Math.max(cents, 0);\n");
  assert.deepEqual(total!.details, { kind: "function", exported: "true", changedLines: "1" });

  assert.ok(!env.notes?.some((n) => n.startsWith("type-check")), `unexpected type-check notes: ${env.notes}`);
  assert.ok(env.notes?.includes("no caller expansions: nothing outside the change references a changed symbol"));
});

test("a change to a class outside its members emits the class once", (t) => {
  const env = run(t, (dir) => {
    edit(dir, "web/src/store.ts", "/** Store counts the records it was given. */", "/** Store counts every record it was given. */");
    edit(dir, "web/src/store.ts", "    this.n++;", "    this.n += 1;");
  });
  assert.deepEqual(env.files?.[0]?.symbols, ["Store", "Store.insert"]);
  const enclosing = role(env, "enclosing");
  assert.deepEqual(
    enclosing.map((e) => e.symbol),
    ["Store"],
  );
  assert.ok(enclosing[0]!.content.includes("this.n += 1;"));
});

test("an untracked file resolves as a whole", (t) => {
  const env = run(t, (dir) => {
    writeFile(dir, "web/src/fresh.ts", "export function one(): number {\n  return 1;\n}\n\nconst two = 2;\n");
  });
  assert.deepEqual(env.files, [{ path: "web/src/fresh.ts", class: "source", symbols: ["one", "two"] }]);
  assert.deepEqual(
    role(env, "enclosing").map((e) => [e.symbol, e.priority]),
    [
      ["one", 83],
      ["two", 51],
    ],
  );
});

test("a type error degrades to notes and the enclosing role survives", (t) => {
  const env = run(t, (dir) => {
    edit(dir, "web/src/store.ts", "=> cents;", '=> cents + "x";');
  });
  assert.deepEqual(
    role(env, "enclosing").map((e) => e.symbol),
    ["total"],
  );
  assert.ok(env.notes?.includes("1 type-check error(s) in the changed files; symbols they name may not resolve"), `${env.notes}`);
  assert.ok(
    env.notes?.some((n) => /^type-check: web\/src\/store\.ts:21:\d+: TS2322: /.test(n)),
    `${env.notes}`,
  );
});

test("a tree with no tsconfig loads with default options and says so", (t) => {
  const dir = fixtureRepo(t, { "lib/a.ts": "export const a = 1;\n" });
  writeFile(dir, "lib/a.ts", "export const a = 2;\n");
  const env = build({ root: dir, baseRef: "HEAD", version: "0.0.0-test" });
  assert.deepEqual(
    role(env, "enclosing").map((e) => e.symbol),
    ["a"],
  );
  assert.ok(
    env.notes?.includes(
      "no tsconfig.json found above the changed TypeScript files; they were loaded with default compiler options",
    ),
  );
});

test("a change with no TypeScript declaration explains every empty role", (t) => {
  const env = run(t, (dir) => {
    writeFile(dir, "README.md", "# fixture, edited\n");
    removeFile(dir, "web/src/money.ts");
  });
  assert.equal(role(env, "enclosing").length, 0);
  for (const r of ["enclosing", "caller", "type", "sibling", "test"]) {
    assert.ok(env.notes?.includes(`no ${r} expansions: the change resolved to no TypeScript declaration`), r);
  }
  // History is driven from the manifest, not from declarations.
  assert.ok(role(env, "history").some((e) => e.file === "web/src/money.ts"), JSON.stringify(env.expansions));
});

test("build is deterministic", (t) => {
  const dir = fixtureRepo(t, baseFiles);
  edit(dir, "web/src/store.ts", "    this.n++;", "    this.n += 1;");
  writeFile(dir, "web/src/fresh.ts", "export const fresh = 1;\n");
  const first = JSON.stringify(build({ root: dir, baseRef: "HEAD", version: "0.0.0-test" }));
  const second = JSON.stringify(build({ root: dir, baseRef: "HEAD", version: "0.0.0-test" }));
  assert.equal(first, second);
});

// ts-morph does not give TypeScript each file's ESM/CommonJS format, so under
// nodenext an ESM package's import.meta reads as an error. That is the loader's
// blind spot, not the change's, and must not be reported as a type error.
test("a nodenext ESM package does not report module-format errors as type errors", (t) => {
  const dir = fixtureRepo(t, {
    "package.json": JSON.stringify({ name: "esm-fixture", type: "module" }) + "\n",
    "tsconfig.json":
      JSON.stringify({
        compilerOptions: {
          module: "NodeNext",
          moduleResolution: "NodeNext",
          target: "ES2022",
          strict: true,
          skipLibCheck: true,
          noEmit: true,
          types: [],
        },
        include: ["src"],
      }) + "\n",
    "src/where.ts": "export const meta = import.meta;\n",
  });
  writeFile(dir, "src/where.ts", "export const meta = import.meta;\nexport const again = import.meta;\n");
  const env = build({ root: dir, baseRef: "HEAD", version: "0.0.0-test" });

  assert.deepEqual(
    role(env, "enclosing").map((e) => e.symbol),
    ["again"],
  );
  assert.ok(!env.notes?.some((n) => n.includes("type-check")), `${env.notes}`);
  assert.ok(
    // One per import.meta in the changed file.
    env.notes?.some((n) => n.startsWith("2 ESM/CommonJS diagnostic(s) were dropped: ")),
    `${env.notes}`,
  );
});

test("uses of a changed symbol are callers once per declaration, and type uses are reference sites", (t) => {
  const env = run(t, (dir) => {
    edit(dir, "web/src/money.ts", "export type Money = number;", "export type Money = number | bigint;");
  });
  const callers = role(env, "caller");
  // store.ts:21 names Money twice — `(cents: Money): Money` — and ships once.
  // The import on line 3 only moves the name and is not a use. The two uses are
  // in different declarations, so they stay two expansions; two uses in one
  // would now be one, since a caller carries the declaration whole.
  assert.deepEqual(
    callers.map((e) => [e.file, e.details?.["line"], e.details?.["kind"], e.details?.["callerSymbol"]]),
    [
      ["web/src/store.ts", "10", "reference-site", "web/src/store.ts:Store.insert"],
      ["web/src/store.ts", "21", "reference-site", "web/src/store.ts:total"],
    ],
  );
  // A caller is named for the declaration that does the using and says what it
  // reaches in details.calls, the shape the test role already used.
  assert.deepEqual(
    callers.map((e) => [e.symbol, e.scope, e.details?.["calls"]]),
    [
      ["Store.insert", "web/src/store.ts:Store.insert", "web/src/money.ts:Money"],
      ["total", "web/src/store.ts:total", "web/src/money.ts:Money"],
    ],
  );
});

// A test that calls a changed function and also one of its callers reaches the
// change both directly and at the second hop. It used to ship twice under the
// test role, once plain and once with hop 2, the same body both times.
test("a test reaching the change directly is not repeated at the second hop", (t) => {
  const env = run(t, (dir) => {
    writeFile(dir, "web/src/bill.ts", 'import { total } from "./store";\n\nexport function bill(c: number): number {\n  return total(c);\n}\n');
    writeFile(
      dir,
      "web/src/bill.test.ts",
      'import { total } from "./store";\nimport { bill } from "./bill";\n\ntest("bill matches total", () => {\n  if (bill(1) !== total(1)) throw new Error("mismatch");\n});\n',
    );
    // Committed, so the test and the caller are context rather than change.
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "bill");
    edit(dir, "web/src/store.ts", "export const total = (cents: Money): Money => cents;", "export const total = (cents: Money): Money => cents * 1;");
  });
  assert.deepEqual(
    role(env, "test").map((e) => [e.symbol, e.details?.["hop"], e.details?.["covers"]]),
    [["bill matches total", undefined, "web/src/store.ts:total"]],
  );
});

// The test above, with the two tests sharing a title. Only the one that names
// total reaches the change directly; the other reaches it through bill and must
// still be reported at the second hop rather than hidden behind its namesake.
test("a test sharing a title with a direct test is still reported at the second hop", (t) => {
  const env = run(t, (dir) => {
    writeFile(dir, "web/src/bill.ts", 'import { total } from "./store";\n\nexport function bill(c: number): number {\n  return total(c);\n}\n');
    writeFile(
      dir,
      "web/src/bill.test.ts",
      'import { total } from "./store";\nimport { bill } from "./bill";\n\ntest("works", () => {\n  if (total(1) !== 1) throw new Error("total");\n});\n\ntest("works", () => {\n  if (bill(1) !== 1) throw new Error("bill");\n});\n',
    );
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "bill");
    edit(dir, "web/src/store.ts", "export const total = (cents: Money): Money => cents;", "export const total = (cents: Money): Money => cents * 1;");
  });
  assert.deepEqual(
    role(env, "test").map((e) => [e.symbol, e.startLine, e.details?.["hop"]]),
    [
      ["works", 4, undefined],
      ["works", 8, "2"],
    ],
  );
});

// A TypeScript project usually has JavaScript in it: a config, a script, a file
// nobody has converted. Those were classified "other" and resolved by nobody,
// which reads to the consumer as a file no provider could speak for rather than
// one this provider could.
test("a changed .js file resolves its declarations", (t) => {
  const dir = fixtureRepo(t, {
    "tsconfig.json": JSON.stringify({ compilerOptions: { allowJs: true, checkJs: false }, include: ["lib"] }, null, 2) + "\n",
    "lib/util.js": "export function half(n) {\n  return n / 2;\n}\n",
    "lib/use.js": "import { half } from './util.js';\n\nexport function quarter(n) {\n  return half(half(n));\n}\n",
  });
  writeFile(dir, "lib/util.js", "export function half(n) {\n  return n >> 1;\n}\n");
  const env = build({ root: dir, baseRef: "HEAD", version: "0.0.0-test" });

  assert.deepEqual(env.files, [{ path: "lib/util.js", class: "source", symbols: ["half"] }]);
  assert.deepEqual(
    role(env, "enclosing").map((e) => e.symbol),
    ["half"],
  );
  // The caller resolves across files the same way it does for TypeScript.
  assert.deepEqual(
    role(env, "caller").map((e) => [e.symbol, e.file, e.details?.["calls"]]),
    [["quarter", "lib/use.js", "lib/util.js:half"]],
  );
});

// The guard on nested declarations. Inner callbacks are declarations now, so
// the innermost answer for a call inside a handler is the handler -- four lines
// wide, which is the window the caller role was changed to stop sending. The
// caller walks back out to the outermost function.
test("a call inside a nested callback still carries the whole enclosing function", (t) => {
  const dir = fixtureRepo(t, {
    "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true }, include: ["lib"] }, null, 2) + "\n",
    "lib/api.ts": "export function refresh(id: string): number {\n  return id.length;\n}\n",
    "lib/page.ts":
      "import { refresh } from './api';\n\n" +
      "export function Page(id: string) {\n" +
      "  const seen = 1;\n" +
      "  const onClick = () => {\n" +
      "    return refresh(id);\n" +
      "  };\n" +
      "  return { onClick, seen };\n" +
      "}\n",
  });
  writeFile(dir, "lib/api.ts", "export function refresh(id: string): number {\n  return id.length + 1;\n}\n");
  const env = build({ root: dir, baseRef: "HEAD", version: "0.0.0-test" });

  const callers = role(env, "caller");
  assert.deepEqual(
    callers.map((e) => [e.symbol, e.startLine, e.endLine]),
    [["Page", 3, 9]],
  );
  // The whole function, so the reviewer sees what the callback returns into.
  assert.ok(callers[0]!.content.includes("return { onClick, seen };"), callers[0]!.content);
});

// The other half: a change inside a nested callback resolves to the callback,
// which is what makes it nameable at all.
test("a change inside a nested callback resolves to the callback", (t) => {
  const dir = fixtureRepo(t, {
    "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true }, include: ["lib"] }, null, 2) + "\n",
    "lib/page.ts":
      "export function Page(id: string) {\n" +
      "  const onClick = () => {\n" +
      "    return id.length;\n" +
      "  };\n" +
      "  return onClick;\n" +
      "}\n",
  });
  writeFile(
    dir,
    "lib/page.ts",
    "export function Page(id: string) {\n" +
      "  const onClick = () => {\n" +
      "    return id.length + 1;\n" +
      "  };\n" +
      "  return onClick;\n" +
      "}\n",
  );
  const env = build({ root: dir, baseRef: "HEAD", version: "0.0.0-test" });
  assert.deepEqual(
    role(env, "enclosing").map((e) => e.symbol),
    ["Page.onClick"],
  );
});

// The other branch: when the resolved context does clear queries, the note says
// where, and still refuses to claim the keys match.
test("a changed cache key names the invalidations found near it", (t) => {
  const dir = fixtureRepo(t, {
    "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true }, include: ["lib"] }, null, 2) + "\n",
    "lib/panel.ts": "export function panel(id: string) {\n  const queryKey = ['items', 'detail', id];\n  return queryKey.join('/');\n}\n",
    "lib/page.ts":
      "import { panel } from './panel';\n\n" +
      "const client = { invalidateQueries: (o: { queryKey: string[] }) => o.queryKey.length };\n\n" +
      "export function page(id: string) {\n" +
      "  client.invalidateQueries({ queryKey: ['items', 'list'] });\n" +
      "  return panel(id);\n" +
      "}\n",
  });
  writeFile(dir, "lib/panel.ts", "export function panel(id: string) {\n  const queryKey = ['items', 'detail', id, 'expanded'];\n  return queryKey.join('/');\n}\n");
  const env = build({ root: dir, baseRef: "HEAD", version: "0.0.0-test" });

  const note = env.notes?.find((n) => n.includes("cache key(s)"));
  assert.ok(note, `${env.notes}`);
  assert.ok(note.includes("lib/page.ts:6 invalidateQueries"), note);
  assert.ok(note.includes("Whether those keys still cover the changed one was not determined"), note);
});
