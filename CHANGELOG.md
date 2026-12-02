# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.0] - 2026-12-02

First release.

### Added

- `haskell` execution engine for Quarto 1.9+.
- `ghci` mode (default): all GHCi cells in a document share one session.
- `runghc` mode: a cell is run as a complete program with `main`.
- In `ghci` mode, each result is shown directly under the code that produced
  it; `results: hold` shows all output at the end of the cell instead.
- Standard Quarto cell options (`eval`, `echo`, `output`, `warning`, `error`)
  and `freeze` support.

[Unreleased]: https://github.com/Alpha9463/quarto-haskell/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/Alpha9463/quarto-haskell/releases/tag/v0.1.0
