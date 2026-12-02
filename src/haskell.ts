// SPDX-License-Identifier: GPL-3.0-or-later
/*
 * haskell.ts
 *
 * Quarto execution engine for Haskell.
 *
 * Each ```{haskell} cell runs in one of two modes, chosen with `--| mode:`:
 *   ghci   (default) every ghci cell in the document shares one GHCi session
 *   runghc the cell is a complete program with `main`, run on its own
 *
 * Results are put into an in-memory Jupyter notebook and rendered with
 * Quarto's own notebook-to-markdown step, so standard cell options (echo,
 * output, warning, error, label, code-fold, ...) behave as in other engines.
 */

import type {
  DependenciesOptions,
  EngineProjectContext,
  ExecuteOptions,
  ExecuteResult,
  ExecutionEngineDiscovery,
  ExecutionEngineInstance,
  ExecutionTarget,
  JupyterCell,
  JupyterNotebook,
  JupyterOutput,
  MappedString,
  PostProcessOptions,
  QuartoAPI,
  QuartoMdCell,
} from "@quarto/types";

import {
  type CellResult,
  type ChunkResult,
  interleave,
  runGhci,
  runRunghc,
} from "./ghc.ts";

let quarto: QuartoAPI;

const kEngineName = "haskell";
const kCellLanguage = "haskell";
const kModes = ["ghci", "runghc"] as const;
type Mode = typeof kModes[number];

/** A Haskell cell to run, and the notebook cell its outputs go into. */
interface HaskellCell {
  cell: QuartoMdCell;
  nbCell: JupyterCell;
  mode: Mode;
}

const haskellEngineDiscovery: ExecutionEngineDiscovery = {
  init: (quartoAPI: QuartoAPI) => {
    quarto = quartoAPI;
  },

  name: kEngineName,
  defaultExt: ".qmd",
  defaultYaml: () => [],
  defaultContent: () => [
    "```{" + kCellLanguage + "}",
    "sum [1 .. 10]",
    "```",
  ],
  validExtensions: () => [],
  claimsFile: (_file: string, _ext: string) => false,
  claimsLanguage: (language: string) =>
    language.toLowerCase() === kCellLanguage,

  canFreeze: true,
  generatesFigures: false,

  launch: (_context: EngineProjectContext): ExecutionEngineInstance => {
    return {
      name: haskellEngineDiscovery.name,
      canFreeze: haskellEngineDiscovery.canFreeze,

      markdownForFile(file: string): Promise<MappedString> {
        return Promise.resolve(quarto.mappedString.fromFile(file));
      },

      target: (file: string, _quiet?: boolean, markdown?: MappedString) => {
        const md = markdown ?? quarto.mappedString.fromFile(file);
        const target: ExecutionTarget = {
          source: file,
          input: file,
          markdown: md,
          metadata: quarto.markdownRegex.extractYaml(md.value),
        };
        return Promise.resolve(target);
      },

      partitionedMarkdown: (file: string) => {
        return Promise.resolve(
          quarto.markdownRegex.partition(Deno.readTextFileSync(file)),
        );
      },

      execute,

      dependencies: (_options: DependenciesOptions) => {
        return Promise.resolve({ includes: {} });
      },

      postprocess: (_options: PostProcessOptions) => Promise.resolve(),
    };
  },
};

async function execute(options: ExecuteOptions): Promise<ExecuteResult> {
  const chunks = await quarto.markdownRegex.breakQuartoMd(
    options.target.markdown,
  );

  const nb: JupyterNotebook = {
    cells: [],
    metadata: {
      kernelspec: {
        name: kEngineName,
        language: kCellLanguage,
        display_name: "Haskell",
      },
    },
    nbformat: 4,
    nbformat_minor: 5,
  };

  // Build the notebook, collecting the Haskell cells that should run.
  const toRun: HaskellCell[] = [];
  for (const cell of chunks.cells) {
    const isHaskell = typeof cell.cell_type === "object" &&
      cell.cell_type.language.toLowerCase() === kCellLanguage;
    if (!isHaskell) {
      // Markdown, raw (front matter) and other languages' cells pass through.
      nb.cells.push({
        cell_type: cell.cell_type === "raw" ? "raw" : "markdown",
        metadata: {},
        source: nbLines(cell.sourceVerbatim.value),
      });
      continue;
    }

    const nbCell: JupyterCell = {
      cell_type: "code",
      metadata: {},
      // Keep the `--|` option lines: Quarto reads cell options from them.
      source: nbLines((cell.sourceWithYaml ?? cell.source).value),
      execution_count: null,
      outputs: [],
    };
    nb.cells.push(nbCell);

    if (cellOption(cell, options, "eval", true) !== false) {
      toRun.push({ cell, nbCell, mode: cellMode(cell) });
    }
  }

  // All ghci cells run first, in one session; then each runghc cell runs.
  // Outputs are attached in document order.
  const ghciResults = await runGhci(
    toRun.filter((c) => c.mode === "ghci").map((c) => c.cell.source.value),
    options.cwd,
    options.tempDir,
  );
  let ghciIndex = 0;
  let executionCount = 0;
  // Interleaved ghci cells become several notebook cells, one per piece of
  // code with its output. After rendering, each piece after the first is
  // merged back into the first one's `.cell` div; `continuations` maps those
  // pieces' ids to the line number their code starts at.
  const pieces = new Map<JupyterCell, JupyterCell[]>();
  const continuations = new Map<string, number>();
  for (const haskellCell of toRun) {
    const chunks = haskellCell.mode === "ghci"
      ? ghciResults[ghciIndex++]
      : undefined;
    const result = chunks ? joinChunks(chunks) : await runRunghc(
      haskellCell.cell.source.value,
      options.cwd,
      options.tempDir,
    );
    haskellCell.nbCell.execution_count = ++executionCount;
    haskellCell.nbCell.outputs = toOutputs(haskellCell, result, options);
    if (chunks && interleaves(haskellCell.cell, options)) {
      const showWarnings =
        cellOption(haskellCell.cell, options, "warning", true) !== false;
      const groups = interleave(chunks, showWarnings);
      if (groups.length > 1) {
        const split = splitCell(haskellCell, groups, options);
        pieces.set(haskellCell.nbCell, split.map((piece) => piece.cell));
        split.slice(1).forEach(({ cell, firstLine }) =>
          continuations.set(cell.id as string, firstLine)
        );
      }
    }
  }
  nb.cells = nb.cells.flatMap((c) => pieces.get(c) ?? [c]);

  return await renderNotebook(nb, options, continuations);
}

/**
 * Should this ghci cell show each output under the code that produced it?
 * Not when the cell asks for `results: hold`; when only code or only output is
 * shown; for a code listing (one code block by definition); with a line
 * highlight spec, which cannot be split across pieces; with `output-location`,
 * which moves everything after the first code block; or in ipynb output, where
 * a notebook cell holds only one block of code.
 */
function interleaves(cell: QuartoMdCell, options: ExecuteOptions): boolean {
  const option = (name: string, defaultValue: unknown) =>
    cellOption(cell, options, name, defaultValue);
  return option("results", "markup") !== "hold" &&
    option("echo", true) === true &&
    option("output", true) === true &&
    option("output-location", undefined) === undefined &&
    typeof option("code-line-numbers", false) === "boolean" &&
    cell.options?.["lst-label"] === undefined &&
    !quarto.format.isIpynbOutput(options.format.pandoc);
}

/**
 * One notebook cell per group of chunks, each carrying the cell's options
 * (except the label and captions, which only the first may have), and the
 * line number its code starts at.
 */
function splitCell(
  haskellCell: HaskellCell,
  groups: ChunkResult[][],
  options: ExecuteOptions,
): { cell: JupyterCell; firstLine: number }[] {
  const { cell, nbCell } = haskellCell;
  let rawLine = 0; // cell lines before this piece
  let cellLeading = 0; // blank lines Quarto drops from the top of the cell
  return groups.map((group, i) => {
    const raw = group.map((chunk) => chunk.code).join("\n");
    // Quarto drops blank lines around a code block; the line numbers must
    // still match those of the whole cell, as shown with `results: hold`.
    const leading = raw.match(/^(?:[ \t]*\n)*/)![0].split("\n").length - 1;
    if (i === 0) cellLeading = leading;
    const firstLine = rawLine + leading - cellLeading + 1;
    rawLine += raw.split("\n").length;
    const code = raw.split("\n").slice(leading).join("\n").trimEnd();
    const cellOptions = Object.entries(cell.options ?? {}).filter(([key]) =>
      i === 0 || !(key === "label" || key.endsWith("-cap"))
    );
    return {
      cell: {
        ...nbCell,
        // Continuation ids never reach the page: their div is merged away.
        id: i === 0
          ? nbCell.id
          : `quarto-haskell-piece-${nbCell.execution_count}-${i}`,
        source: [
          // JSON is valid YAML, so option keys and values survive as they are.
          ...cellOptions.map(([k, v]) =>
            `--| ${JSON.stringify(k)}: ${JSON.stringify(v)}\n`
          ),
          ...nbLines(code),
        ],
        outputs: toOutputs(haskellCell, joinChunks(group), options),
      },
      firstLine,
    };
  });
}

/** One cell's result from the results of its chunks. */
function joinChunks(chunks: ChunkResult[]): CellResult {
  return {
    stdout: chunks.map((c) => c.stdout).join(""),
    stderr: chunks.map((c) => c.stderr).join(""),
    failed: chunks.some((c) => c.failed),
  };
}

/** Split text into notebook source lines, each keeping its newline. */
function nbLines(text: string): string[] {
  return text.split(/(?<=\n)/);
}

/**
 * A cell option, falling back to the document's execution options, then its
 * render options (where `code-line-numbers` and `output-location` live).
 */
function cellOption(
  cell: QuartoMdCell,
  options: ExecuteOptions,
  name: string,
  defaultValue: unknown,
): unknown {
  return cell.options?.[name] ?? options.format.execute[name] ??
    options.format.render[name] ?? defaultValue;
}

function cellMode(cell: QuartoMdCell): Mode {
  const mode = cell.options?.mode ?? "ghci";
  if (!kModes.includes(mode as Mode)) {
    throw new Error(
      `${cellLocation(cell)}: unknown mode '${mode}'. ` +
        `Use one of: ${kModes.join(", ")}.`,
    );
  }
  return mode as Mode;
}

function cellLocation(cell: QuartoMdCell): string {
  const label = cell.options?.label ? ` '${cell.options.label}'` : "";
  return `Haskell cell${label} at line ${cell.cellStartLine}`;
}

/** Turn a cell's result into notebook outputs, failing on disallowed errors. */
function toOutputs(
  { cell, mode }: HaskellCell,
  result: CellResult,
  options: ExecuteOptions,
): JupyterOutput[] {
  if (result.failed && cellOption(cell, options, "error", false) !== true) {
    throw new Error(
      `${cellLocation(cell)} failed:\n\n${result.stderr.trimEnd()}\n\n` +
        "Add `--| error: true` to the cell to show errors in the document.",
    );
  }
  const outputs: JupyterOutput[] = [];
  if (result.stdout) {
    outputs.push({
      output_type: "stream",
      name: "stdout",
      text: result.stdout,
    });
  }
  if (result.stderr && result.failed) {
    outputs.push({
      output_type: "error",
      ename: "Error",
      evalue: mode === "ghci" ? "GHCi reported an error" : "runghc failed",
      traceback: [result.stderr.trimEnd()],
    });
  } else if (result.stderr) {
    // Compiler warnings: shown unless the cell sets `warning: false`.
    outputs.push({
      output_type: "stream",
      name: "stderr",
      text: result.stderr,
    });
  }
  return outputs;
}

/** Render the executed notebook to markdown with Quarto's Jupyter machinery. */
async function renderNotebook(
  nb: JupyterNotebook,
  options: ExecuteOptions,
  continuations: Map<string, number>,
): Promise<ExecuteResult> {
  const assets = quarto.jupyter.assets(
    options.target.input,
    options.format.pandoc.to,
  );
  const result = await quarto.jupyter.toMarkdown(nb, {
    executeOptions: options,
    language: kCellLanguage,
    assets,
    execute: options.format.execute,
    keepHidden: options.format.render["keep-hidden"] as boolean | undefined,
    toHtml: quarto.format.isHtmlCompatible(options.format),
    toLatex: quarto.format.isLatexOutput(options.format.pandoc),
    toMarkdown: quarto.format.isMarkdownOutput(options.format),
    toIpynb: quarto.format.isIpynbOutput(options.format.pandoc),
    toPresentation: quarto.format.isPresentationOutput(options.format.pandoc),
    preserveCodeCellYaml:
      options.format.render["produce-source-notebook"] === true,
  });

  const cellsMd: string[] = [];
  for (const { id, markdown } of result.cellOutputs) {
    cellsMd.push(markdown);
    const firstLine = continuations.get(id);
    if (firstLine !== undefined) mergeIntoPrevious(cellsMd, firstLine);
  }
  // The prefix and suffix carry notebook-level output, such as the
  // kernelspec when rendering to ipynb.
  const markdown = [
    result.notebookOutputs?.prefix ?? "",
    ...cellsMd,
    result.notebookOutputs?.suffix ?? "",
  ].join("");

  return {
    engine: kEngineName,
    markdown,
    supporting: [],
    filters: [],
    pandoc: result.pandoc,
    preserve: result.htmlPreserve,
    postProcess: !!result.htmlPreserve &&
      Object.keys(result.htmlPreserve).length > 0,
  };
}

/**
 * Move the last cell's contents into the `.cell` div before it, dropping the
 * closing fence of the one and the opening fence of the other. If either is
 * not shaped as expected, both are left as they are: the pieces then show as
 * separate cells, with nothing lost. Numbered code continues from `firstLine`.
 */
function mergeIntoPrevious(cellsMd: string[], firstLine: number) {
  const closing = /\n:::\n+$/;
  const opening = /^::: \{.*\}\n/;
  const [prev, next] = cellsMd.slice(-2);
  if (!closing.test(prev ?? "") || !opening.test(next)) return;
  // `startFrom` has no effect unless lines are numbered.
  const body = next.replace(opening, "").replace(
    /^(`{3,} \{[^}\n]*\.cell-code[^}\n]*)\}/m,
    `$1 startFrom="${firstLine}"}`,
  );
  cellsMd.splice(-2, 2, prev.replace(closing, "\n\n") + body);
}

export default haskellEngineDiscovery;
