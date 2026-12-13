import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { build } from "../src/build.ts";
import { compareStrings, validate, type Envelope, type Expansion } from "../src/envelope.ts";
import { fixtureRepo, writeFile } from "./helpers.ts";

const tsconfig =
  JSON.stringify({
    compilerOptions: {
      strict: true,
      target: "ES2022",
      module: "ESNext",
      moduleResolution: "Bundler",
      skipLibCheck: true,
      noEmit: true,
    },
    include: ["src", "test"],
  }) + "\n";

const files: Record<string, string> = {
  "tsconfig.json": tsconfig,
  "src/user.ts": `export interface User {
  id: string;
  age: number;
}

export type Pair = {
  left: string;
};
`,
  // Mentions the type without reading a property that will change.
  "src/mentions.ts": `import type { User } from "./user";

export function describeUser(u: User): string {
  return u.id;
}

export function ids(users: User[]): string[] {
  return users.map((u) => u.id);
}
`,
  "src/ages.ts": `import type { User } from "./user";

export function totalAge(users: User[]): number {
  let n = 0;
  for (const u of users) {
    n += u.age;
  }
  return n;
}

export const sample: User = { id: "a", age: 3 };
`,
  "test/mentions.test.ts": `import { test } from "node:test";

import { describeUser } from "../src/mentions";

test("describes a user", () => {
  describeUser(JSON.parse("{}"));
});
`,
  "test/ages.test.ts": `import { test } from "node:test";

import { totalAge } from "../src/ages";
import type { User } from "../src/user";

test("totals ages", () => {
  const user = { id: "a" } as User;
  totalAge([user]);
  void user.age;
});
`,
};

function run(t: TestContext, edits: [rel: string, from: string, to: string][]): Envelope {
  const dir = fixtureRepo(t, files);
  for (const [rel, from, to] of edits) {
    const content = readFileSync(join(dir, rel), "utf8");
    assert.ok(content.includes(from), `fixture ${rel} lacks ${JSON.stringify(from)}`);
    writeFile(dir, rel, content.replace(from, to));
  }
  const env = build({ root: dir, baseRef: "HEAD", version: "0.0.0-test" });
  assert.equal(validate(env), undefined);
  return env;
}

const ofRole = (env: Envelope, role: string): Expansion[] => (env.expansions ?? []).filter((e) => e.role === role);
const bySymbol = (es: Expansion[]): Expansion[] => [...es].sort((a, b) => compareStrings(a.symbol ?? "", b.symbol ?? ""));
const uses = (env: Envelope): Expansion[] => [...ofRole(env, "caller"), ...ofRole(env, "test")];

test("a widely used type that gains a property produces no caller or test expansions", (t) => {
  const env = run(t, [["src/user.ts", "  age: number;\n}", "  age: number;\n  name?: string;\n}"]]);
  assert.deepEqual(
    uses(env).map((e) => [e.role, e.symbol]),
    [],
  );
});

test("an edited property follows the code that uses that property, and no other", (t) => {
  const env = run(t, [["src/user.ts", "  age: number;", "  age: bigint | number;"]]);
  const callers = bySymbol(ofRole(env, "caller"));
  assert.deepEqual(
    callers.map((e) => [e.symbol, e.details?.["calls"]]),
    [
      ["sample", "src/user.ts:User.age"],
      ["totalAge", "src/user.ts:User.age"],
    ],
  );
  assert.deepEqual(
    ofRole(env, "test")
      .filter((e) => e.details?.["hop"] === undefined)
      .map((e) => [e.file, e.details?.["covers"]]),
    [["test/ages.test.ts", "src/user.ts:User.age"]],
  );
});

test("a type literal's edited property is followed the same way", (t) => {
  const dir = fixtureRepo(t, {
    ...files,
    "src/pairs.ts": `import type { Pair } from "./user";

export function left(p: Pair): string {
  return p.left;
}

export function other(p: Pair): Pair {
  return p;
}
`,
  });
  writeFile(dir, "src/user.ts", readFileSync(join(dir, "src/user.ts"), "utf8").replace("left: string;", "left: string | null;"));
  const env = build({ root: dir, baseRef: "HEAD", version: "0.0.0-test" });
  assert.deepEqual(
    ofRole(env, "caller").map((e) => [e.symbol, e.details?.["calls"]]),
    [["left", "src/user.ts:Pair.left"]],
  );
});

test("a property that changed only in white space is not a changed property", (t) => {
  const env = run(t, [
    ["src/user.ts", "  age: number;", "  age:   number;"],
    ["src/user.ts", "  id: string;", "  id: string | null;"],
  ]);
  assert.deepEqual(
    bySymbol(ofRole(env, "caller")).map((e) => [e.symbol, e.details?.["calls"]]),
    [
      ["describeUser", "src/user.ts:User.id"],
      ["ids", "src/user.ts:User.id"],
      ["sample", "src/user.ts:User.id"],
    ],
  );
});

test("a change to the header line keeps every mention of the type", (t) => {
  const env = run(t, [["src/user.ts", "export interface User {", "export interface User extends Object {"]]);
  const symbols = bySymbol(ofRole(env, "caller")).map((e) => e.symbol);
  assert.deepEqual(symbols, ["describeUser", "ids", "sample", "totalAge"]);
  for (const e of ofRole(env, "caller")) {
    assert.equal(e.details?.["calls"], "src/user.ts:User");
  }
});

test("removing a property keeps the type's own uses", (t) => {
  const env = run(t, [["src/user.ts", "  age: number;\n", ""]]);
  assert.ok(ofRole(env, "caller").some((e) => e.symbol === "describeUser"));
});

test("renaming a property keeps the type's own uses", (t) => {
  const env = run(t, [["src/user.ts", "  age: number;", "  years: number;"]]);
  assert.ok(ofRole(env, "caller").some((e) => e.symbol === "describeUser"));
});
