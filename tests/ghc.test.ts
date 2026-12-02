// SPDX-License-Identifier: GPL-3.0-or-later
import { assert, assertEquals } from "jsr:@std/assert@1";
import {
  type ChunkResult,
  ghciChunks,
  ghciScript,
  hasGhciError,
  interleave,
  runGhci,
  runRunghc,
  splitOutput,
  statementKind,
  toGhciInput,
} from "../src/ghc.ts";

// --- statementKind -----------------------------------------------------------

Deno.test("declarations are recognised", () => {
  for (
    const code of [
      "x = 1",
      "x |> f = f x",
      "a `plus` b = a + b",
      'classify n\n  | n < 0 = "negative"',
      "(a, b) = (1, 2)",
      "data Shape = Circle Double | Square Double",
      "instance Show Foo where",
      "infixl 1 |>",
      "{-# INLINE square #-}",
      "main = do\n  name <- getLine\n  putStrLn name",
      "f x = y\n  where y = x * 2",
      "f = \\case\n  0 -> 1\n  n | n > 0 -> n",
    ]
  ) assertEquals(statementKind(code), "declaration", code);
});

Deno.test("type signatures are recognised", () => {
  for (
    const code of [
      "f :: Int -> Int",
      "width, height :: Int",
      "(|>) :: a -> (a -> b) -> b",
      "σ ∷ Double",
    ]
  ) assertEquals(statementKind(code), "signature", code);
});

Deno.test("expressions, imports and binds are not declarations", () => {
  for (
    const code of [
      "sum [1 .. 10]",
      "print (1 == 1)",
      "x <= y",
      'read "3" :: Int',
      "print p { age = 2 }",
      "let x = 5",
      "import Data.List (sortOn)",
      "name <- getLine",
      "map (\\x -> x * 2) [1, 2]",
      "'=' : \"=\"",
      "forM_ [1 .. 3] $ \\i -> do\n  let s = i * i\n  print s",
      "print $ let z = 3 in z",
      'print $ case 3 of\n  n | n > 2 -> "big"',
      'print $ if | True -> "yes" | otherwise -> "no"',
      "case x of\n  1 -> True",
    ]
  ) assertEquals(statementKind(code), "expression", code);
});

// --- toGhciInput -------------------------------------------------------------

Deno.test("single-line expressions pass through unchanged", () => {
  assertEquals(
    toGhciInput("let xs = [1..10]\nsum xs\n"),
    "let xs = [1..10]\nsum xs",
  );
});

Deno.test("consecutive declarations are sent as one block", () => {
  const decls = [
    "isEven :: Int -> Bool",
    "isEven 0 = True",
    "isEven n = isOdd (n - 1)",
    "isOdd :: Int -> Bool",
    "isOdd 0 = False",
    "isOdd n = isEven (n - 1)",
  ];
  assertEquals(
    toGhciInput([...decls, "isEven 10"].join("\n")),
    [":{", ...decls, ":}", "isEven 10"].join("\n"),
  );
});

Deno.test("an annotated expression after a declaration is run on its own", () => {
  assertEquals(toGhciInput("x = 5\nmaxBound :: Int"), "x = 5\nmaxBound :: Int");
});

Deno.test("a comment between declarations does not split them", () => {
  assertEquals(
    toGhciInput("f :: Int\n{- note -}\nf = 1"),
    ":{\nf :: Int\n{- note -}\nf = 1\n:}",
  );
});

Deno.test("{- in a string or line comment does not start a block comment", () => {
  assertEquals(
    toGhciInput('putStrLn "{-"\n-- {- not a comment\n1 + 1\n2 + 2'),
    'putStrLn "{-"\n:{\n-- {- not a comment\n1 + 1\n:}\n2 + 2',
  );
});

Deno.test("user :{ :} blocks pass through and the rest is still grouped", () => {
  assertEquals(
    toGhciInput(":{\ng :: Int\ng = 1\n:}\nh :: Int\nh = 2\nh"),
    ":{\ng :: Int\ng = 1\n:}\n:{\nh :: Int\nh = 2\n:}\nh",
  );
});

Deno.test("an unclosed user :{ block is closed at the end of the cell", () => {
  assertEquals(toGhciInput(":{\ng = 1"), ":{\ng = 1\n:}");
});

// --- script and output -------------------------------------------------------

Deno.test("chunks cover every line of the cell, in order", () => {
  const code = [
    "",
    "-- squares",
    "square :: Int -> Int",
    "square x = x * x",
    "",
    "square 3",
    "",
    "map square [1, 2]",
  ].join("\n");
  const chunks = ghciChunks(code);
  assertEquals(chunks, [
    {
      code: "\n-- squares\nsquare :: Int -> Int\nsquare x = x * x\n",
      input: ":{\n-- squares\nsquare :: Int -> Int\nsquare x = x * x\n:}",
    },
    { code: "square 3\n", input: "square 3" },
    { code: "map square [1, 2]", input: "map square [1, 2]" },
  ]);
  assertEquals(chunks.map((c) => c.code).join("\n"), code);
});

Deno.test("comments go with the code after them; trailing ones need no input", () => {
  assertEquals(ghciChunks("sum [1]\n-- doubled\nmap (* 2) [1]\n-- the end"), [
    { code: "sum [1]", input: "sum [1]" },
    {
      code: "-- doubled\nmap (* 2) [1]\n-- the end",
      input: ":{\n-- doubled\nmap (* 2) [1]\n:}",
    },
  ]);
  assertEquals(ghciChunks("-- only a comment"), [
    { code: "-- only a comment", input: "" },
  ]);
});

Deno.test("interleave ends each group at a chunk that shows something", () => {
  const chunk = (
    code: string,
    out: Partial<ChunkResult> = {},
  ): ChunkResult => ({ code, stdout: "", stderr: "", failed: false, ...out });
  const decl = chunk("x = 1");
  const sum = chunk("sum [x]", { stdout: "1\n" });
  const warn = chunk("head [x]", { stdout: "1\n", stderr: "warning" });
  const quiet = chunk("y = 2");
  const err = chunk("oops", { stderr: "error", failed: true });
  const warnOnly = chunk("z = head []", { stderr: "warning" });
  assertEquals(interleave([decl, sum, quiet, err, warn], true), [
    [decl, sum],
    [quiet, err],
    [warn],
  ]);
  // Trailing chunks without output form their own last group.
  assertEquals(interleave([sum, quiet], true), [[sum], [quiet]]);
  // Nothing shown at all: one group.
  assertEquals(interleave([decl, quiet], true), [[decl, quiet]]);
  // A warning only splits the cell when warnings are shown.
  assertEquals(interleave([warnOnly, sum], true), [[warnOnly], [sum]]);
  assertEquals(interleave([warnOnly, sum], false), [[warnOnly, sum]]);
});

Deno.test("script ends each chunk with stdout and stderr markers", () => {
  const script = ghciScript(
    [{ code: "1 + 1", input: "1 + 1" }, { code: "2 + 2", input: "2 + 2" }],
    "<<<M>>>",
  );
  assertEquals(
    script.split('System.IO.hPutStrLn System.IO.stdout "<<<M>>>"').length,
    3,
  );
  assertEquals(
    script.split('System.IO.hPutStrLn System.IO.stderr "<<<M>>>"').length,
    3,
  );
  assert(script.startsWith(':set prompt ""\n'));
});

Deno.test("output splits per cell, keeping output without a newline", () => {
  assertEquals(
    splitOutput("2\n<<<M>>>\nno newline<<<M>>>\n", "<<<M>>>", 3),
    ["2\n", "no newline", ""],
  );
});

Deno.test("errors and exceptions are detected, warnings are not", () => {
  assert(
    hasGhciError(
      "<interactive>:7:1: error: [GHC-88464]\n    Variable not in scope",
    ),
  );
  assert(hasGhciError("<no location info>: error: [GHC-35235]"));
  assert(hasGhciError("<interactive>: error: [GHCi-54713]"));
  assert(hasGhciError("*** Exception: Prelude.head: empty list"));
  assert(
    !hasGhciError("<interactive>:8:1: warning: [GHC-63394] [-Wx-partial]"),
  );
});

// --- against real GHC (skipped when GHC is not installed) --------------------

const hasGhc = await new Deno.Command("ghci", { args: ["--version"] })
  .output().then((o) => o.success, () => false);

function ghcTest(name: string, fn: (dir: string) => Promise<void>) {
  Deno.test({
    name: `ghc: ${name}`,
    ignore: !hasGhc,
    fn: async () => {
      const dir = await Deno.makeTempDir();
      try {
        await fn(dir);
      } finally {
        await Deno.remove(dir, { recursive: true });
      }
    },
  });
}

const kGhciCases: { name: string; cell: string; expected: string }[] = [
  {
    name: "guards after a bare first line",
    cell:
      'classify :: Int -> String\nclassify 0 = "zero"\nclassify n\n  | n < 0 = "negative"\n  | otherwise = "positive"\nclassify 0',
    expected: '"zero"\n',
  },
  {
    name: "mutual recursion",
    cell:
      "isEven :: Int -> Bool\nisEven 0 = True\nisEven n = isOdd (n - 1)\nisOdd :: Int -> Bool\nisOdd 0 = False\nisOdd n = isEven (n - 1)\nisEven 10",
    expected: "True\n",
  },
  {
    name: "operator with signature and fixity",
    cell: "infixl 1 |>\n(|>) :: a -> (a -> b) -> b\nx |> f = f x\n3 |> (+ 1)",
    expected: "4\n",
  },
  {
    name: "multi-name signature",
    cell: "width, height :: Int\nwidth = 3\nheight = 4\nwidth * height",
    expected: "12\n",
  },
  {
    name: "pragma between signature and equation",
    cell:
      "square :: Int -> Int\n{-# INLINE square #-}\nsquare x = x * x\nsquare 5",
    expected: "25\n",
  },
  {
    name: "block comment in column 0",
    cell: "{-\nA comment\nover lines\n-}\nf :: Int\nf = 7\nf",
    expected: "7\n",
  },
  {
    name: "record updates are expressions",
    cell:
      "data P = P { age :: Int } deriving Show\np = P 1\nprint p { age = 2 }\nprint p { age = 3 }",
    expected: "P {age = 2}\nP {age = 3}\n",
  },
  {
    name: "do block with binds",
    cell: "main :: IO ()\nmain = do\n  let x = 2\n  print (x * 21)\nmain",
    expected: "42\n",
  },
  {
    name: "forM_ with a let after a definition",
    cell:
      "import Control.Monad (forM_)\nsquare :: Int -> Int\nsquare x = x * x\nforM_ [1 .. 3] $ \\i -> do\n  let s = square i\n  print s",
    expected: "1\n4\n9\n",
  },
  {
    name: "case with guards after a definition",
    cell:
      'f :: Int -> Int\nf = (* 2)\nprint $ case f 3 of\n  n | n > 3 -> "big"\n    | otherwise -> "small"',
    expected: '"big"\n',
  },
  {
    name: "annotated expression after a definition",
    cell: "x = 5\nmaxBound :: Int",
    expected: "9223372036854775807\n",
  },
  {
    name: "{- inside a string",
    cell: 'putStrLn "{-"\n1 + 1\n2 + 2',
    expected: "{-\n2\n4\n",
  },
];

for (const { name, cell, expected } of kGhciCases) {
  ghcTest(name, async (dir) => {
    const [chunks] = await runGhci([cell], dir, dir);
    assertEquals(chunks.map((c) => c.stderr).join(""), "");
    assertEquals(chunks.map((c) => c.stdout).join(""), expected);
  });
}

ghcTest(
  "state carries between cells, and getLine cannot eat the script",
  async (dir) => {
    const results =
      (await runGhci(["let x = 41", "name <- getLine", "x + 1"], dir, dir))
        .map(([chunk]) => chunk);
    assertEquals(results.map((r) => r.stdout), ["", "", "42\n"]);
    assert(results[1].failed && results[1].stderr.includes("end of file"));
    assert(!results[2].failed);
  },
);

ghcTest("cells after :quit are reported as failed", async (dir) => {
  const results = (await runGhci(['"first"', ":quit", '"third"'], dir, dir))
    .map(([chunk]) => chunk);
  assertEquals(results[0], {
    code: '"first"',
    stdout: '"first"\n',
    stderr: "",
    failed: false,
  });
  assert(results[1].failed && results[2].failed);
  assert(results[2].stderr.includes("GHCi exited before this code finished"));
});

ghcTest("output is split per chunk within a cell", async (dir) => {
  const [chunks] = await runGhci(
    ["xs = [1, 2, 3]\nsum xs\nhead []\nmap (* 2) xs"],
    dir,
    dir,
  );
  assertEquals(chunks.map((c) => c.code), [
    "xs = [1, 2, 3]",
    "sum xs",
    "head []",
    "map (* 2) xs",
  ]);
  assertEquals(chunks.map((c) => c.stdout), ["", "6\n", "", "[2,4,6]\n"]);
  assertEquals(chunks.map((c) => c.failed), [false, false, true, false]);
});

ghcTest(
  "runghc shows the program as Main.hs and reports bare exit codes",
  async (dir) => {
    const ok = await runRunghc('main = putStrLn "hi"', dir, dir);
    assertEquals(ok, { stdout: "hi\n", stderr: "", failed: false });
    const typeError = await runRunghc('main = putStrLn (1 + "a")', dir, dir);
    assert(typeError.failed && typeError.stderr.startsWith("Main.hs:1:"));
    const exit = await runRunghc(
      "import System.Exit\nmain = exitWith (ExitFailure 2)",
      dir,
      dir,
    );
    assertEquals(exit.stderr, "runghc exited with code 2.\n");
  },
);
