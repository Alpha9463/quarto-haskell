# Haskell Engine for Quarto

A [Quarto](https://quarto.org) execution engine that runs Haskell code cells
with GHC and puts their output into your document: an interactive GHCi session
or a complete program run with `runghc`.

````markdown
```{haskell}
let xs = [1 .. 10]
sum xs
```
````

renders as the code followed by its output, `55`.

## Requirements

- Quarto 1.9 or later (the first version with engine extensions).
- [GHC](https://www.haskell.org/ghcup/), with `ghci` and `runghc` on your
  `PATH`. Neither Python nor Jupyter is needed.

## Installing

```bash
quarto add alpha9463/quarto-haskell
```

This installs the extension under `_extensions/`. If you use version control,
check that directory in. To install a specific release, add its tag:
`quarto add alpha9463/quarto-haskell@v0.1.0`.

## Using

Set the engine in the document's front matter, then write `{haskell}` cells:

````markdown
---
title: "My document"
engine: haskell
---

```{haskell}
map (* 2) [1, 2, 3]
```
````

Quarto runs one engine per document, so cells in other languages are shown but
not run.

### Modes

Each cell runs in one of two modes, named after the GHC tool that runs it. Set
the mode with the `mode` cell option.

| Mode | What it does |
| --- | --- |
| `ghci` (default) | Runs the cell in GHCi and shows each expression's result. All `ghci` cells in a document share **one** session, so definitions carry from cell to cell. |
| `runghc` | Treats the cell as a complete program with a `main` and runs it on its own, like `runghc Main.hs`. Shows what the program prints. |

````markdown
```{haskell}
--| mode: runghc
main :: IO ()
main = putStrLn "Hello from runghc"
```
````

Cell options use Haskell's comment syntax, `--|`.

### Output next to the code that produced it

In `ghci` mode, each result appears directly under the line that produced it,
as it would in GHCi:

````markdown
```{haskell}
xs = [1 .. 5]
sum xs
map (* 2) xs
```
````

renders as `xs = [1 .. 5]` and `sum xs`, then `15`, then `map (* 2) xs`, then
`[2,4,6,8,10]`. Lines with no output, such as definitions, stay with the code
that follows them. An error appears under the line that caused it.

To show all of a cell's output at the end instead, set `results: hold` on the
cell, or for the whole document:

```yaml
execute:
  results: hold
```

Output is also kept at the end of the cell when the cell sets `echo: false`,
`output: false` or `echo: fenced`, when it is a code listing (`lst-label`),
when `code-line-numbers` highlights specific lines, when `output-location` is
set (as in slides), and when rendering to `ipynb`. `runghc` cells always show
their output at the end. With `code-fold`, each piece of code folds
separately.

### Multi-line definitions in GHCi mode

GHCi reads its input one line at a time. The engine joins lines that belong
together before sending them:

- Indented lines continue the line above them, so `main = do` blocks, guards
  and multi-line expressions work.
- Consecutive declarations (type signatures, equations, `data`, `class`,
  `instance` and so on) are sent together, as they would be in a source file.
  Signatures stay with their equations, and functions can call each other.
- Expressions, `import`s, `let`s and `x <- action` binds are run one at a time,
  and each expression's result is printed.

````markdown
```{haskell}
factorial :: Integer -> Integer
factorial 0 = 1
factorial n = n * factorial (n - 1)

factorial 20
```
````

Because a run of declarations is sent as one unit, defining the same name
twice in a row is an error ("Multiple declarations"), just as in a source file.
To redefine a name, do it in a later cell or after an expression.

If the engine groups something the wrong way, wrap it in GHCi's own `:{` and
`:}` lines. Those blocks are sent to GHCi exactly as written.

### Execution order

All `ghci` cells run first, in document order, in one GHCi session. Each
`runghc` cell then runs as its own program. Output always appears under the
cell that produced it. Cells run from the document's directory and get no
standard input, so reading stdin fails with an end-of-file error.

### Cell options

Quarto's standard cell options work as they do with other engines, either on a
cell (`--| echo: false`) or for the whole document under `execute:`. For
example:

| Option | Effect |
| --- | --- |
| `eval: false` | Show the code without running it. |
| `echo: false` | Show the output without the code. |
| `output: false` | Run the code but hide its output. |
| `warning: false` | Hide GHC warnings. |
| `error: true` | Show errors in the document instead of stopping the render. |
| `results: hold` | Show all of a cell's output at the end of the cell. |

By default, a compile error or an uncaught exception stops the render and
reports the cell that failed.

### Freezing

The engine supports Quarto's [`freeze`](https://quarto.org/docs/projects/code-execution.html#freeze)
option, so a project can skip re-running Haskell on every render.

## Security

Rendering a document runs its Haskell code on your machine with your
permissions. Only render documents you trust.

## Limitations

- Inline expressions (`` `{haskell} expr` ``) are not supported.
- Plots and other figures are not supported; output is text.
- In `ghci` mode, text in column 0 inside a `MultilineStrings` string
  (`"""`) is mistaken for a new statement. Indent it, or use a `runghc` cell.
- There is no timeout: a cell that never finishes stops the render from
  finishing too.
- Cells can only use packages GHC can already see (its bundled packages and
  any you installed globally). Cabal and Stack project dependencies are not
  loaded.

## Contributing

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) to get
started.

## Licence

[GPL-3.0-or-later](LICENSE).
