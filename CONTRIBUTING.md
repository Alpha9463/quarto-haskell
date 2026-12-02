# Contributing

Thanks for helping improve the Haskell engine for Quarto. Bug reports, fixes,
documentation and ideas are all welcome.

## Reporting a bug

Open an issue and include:

- your Quarto version (`quarto --version`) and GHC version (`ghc --version`),
- a minimal `.qmd` that shows the problem,
- what you expected and what happened, including any error output.

## Development setup

You need Quarto 1.9 or later and GHC (`ghci` and `runghc` on your `PATH`).
Quarto bundles Deno, so nothing else is required.

```text
src/haskell.ts                  the engine's Quarto side: cell options, rendering
src/ghc.ts                      runs GHCi and runghc, and groups GHCi input (tested)
tests/                          unit tests
_extensions/haskell/haskell.js  the bundled engine that `quarto add` installs
example.qmd                     a document that exercises every feature
interleave.qmd                  checks output placement with each cell option
```

### Build

The engine is written in TypeScript and bundled into one JavaScript file:

```bash
quarto call build-ts-extension src/haskell.ts
```

The bundle `_extensions/haskell/haskell.js` is committed, because it is what
users install. **Rebuild it and commit it with every change to `src/`.**

### Test

Run the unit tests with the Deno that ships with Quarto:

```bash
"$(dirname "$(readlink -f "$(command -v quarto)")")/tools/$(uname -m | sed 's/arm64/aarch64/')/deno" test --allow-run --allow-read --allow-write tests/
```

Lint and format the TypeScript with the same Deno (`deno lint src tests` and
`deno fmt src tests`); CI fails if either reports a problem.

Then render the example document and check its output:

```bash
quarto render example.qmd
```

The tests in `tests/ghc.test.ts` that start with `ghc:` run real GHC, and
are skipped when GHC is not installed. Add a case there for any Haskell input
the engine mishandles.

`interleave.qmd` covers how `ghci` output is placed next to its code,
with each standard cell option. If you change that, render it to `html`, `gfm`,
`ipynb` and `typst` and check each numbered case.

When you fix a bug, add a test that fails without the fix. Behaviour that
depends on Quarto itself (cell options, rendering) is best covered by a case
in `example.qmd`.

## Pull requests

1. Fork the repository and create a branch from `main`.
2. Keep each pull request to one change, with commits that are easy to review.
3. Make sure the tests pass, the example renders, and the bundle is rebuilt.
4. Update `README.md` for user-visible changes, and add a line under
   **Unreleased** in `CHANGELOG.md`.

## Licence

By contributing, you agree that your contributions are licensed under the
project's [GPL-3.0-or-later](LICENSE) licence.
