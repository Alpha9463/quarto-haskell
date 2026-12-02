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
  for (const haskellCell of toRun) {
    const result = haskellCell.mode === "ghci"
      ? joinChunks(ghciResults[ghciIndex++])
      : await runRunghc(
        haskellCell.cell.source.value,
        options.cwd,
        options.tempDir,
      );
    haskellCell.nbCell.execution_count = ++executionCount;
    haskellCell.nbCell.outputs = toOutputs(haskellCell, result, options);
  }

  return await renderNotebook(nb, options);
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

/** A cell option, falling back to the document's `execute:` options. */
function cellOption(
  cell: QuartoMdCell,
  options: ExecuteOptions,
  name: string,
  defaultValue: unknown,
): unknown {
  return cell.options?.[name] ?? options.format.execute[name] ?? defaultValue;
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
    outputs.push({ output_type: "stream", name: "stdout", text: result.stdout });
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
    outputs.push({ output_type: "stream", name: "stderr", text: result.stderr });
  }
  return outputs;
}

/** Render the executed notebook to markdown with Quarto's Jupyter machinery. */
async function renderNotebook(
  nb: JupyterNotebook,
  options: ExecuteOptions,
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

  // The prefix and suffix carry notebook-level output, such as the
  // kernelspec when rendering to ipynb.
  const markdown = [
    result.notebookOutputs?.prefix ?? "",
    ...result.cellOutputs.map((output) => output.markdown),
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

export default haskellEngineDiscovery;
