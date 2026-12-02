// SPDX-License-Identifier: GPL-3.0-or-later
/*
 * ghc.ts
 *
 * Everything that talks to GHC: turning cell code into GHCi input, running
 * GHCi and runghc, and splitting their output back into per-cell results.
 * Nothing here depends on Quarto, so it can be tested on its own.
 */

/** What one cell (or one chunk of a cell) printed, and whether it failed. */
export interface CellResult {
  stdout: string;
  stderr: string;
  failed: boolean;
}

/**
 * One chunk of a GHCi cell: a statement, or a run of declarations, that GHCi
 * runs as a unit. `code` is the cell's source lines for it, including any blank
 * lines up to the next chunk, so joining the chunks' `code` with newlines gives
 * back the cell exactly. `input` is what GHCi is sent.
 */
export interface GhciChunk {
  code: string;
  input: string;
}

/** A chunk with what it printed. */
export interface ChunkResult extends CellResult {
  code: string;
}

// --- Lexing ------------------------------------------------------------------

interface Token {
  kind: "op" | "word";
  text: string;
  index: number;
  depth: number;
}

const kSymbolChar = /[!#$%&*+./<=>?@\\^|\-~:∷→←⇒]/;
const kIdentifierStart = /[\p{L}_]/u;
const kIdentifierChar = /[\p{L}\p{N}_']/u;
const kUnicodeOps: Record<string, string> = { "∷": "::", "→": "->", "←": "<-" };

/**
 * Operator and word tokens of `code`, skipping strings, character literals and
 * comments, each with its bracket depth. `state.comment` is the block comment
 * nesting at the start, and is updated to the nesting at the end, so a caller
 * can scan line by line.
 */
function* tokens(
  code: string,
  state = { comment: 0 },
): Generator<Token> {
  let depth = 0;
  let i = 0;
  while (i < code.length) {
    const c = code[i];
    if (state.comment > 0) {
      if (code.startsWith("{-", i)) state.comment++, i += 2;
      else if (code.startsWith("-}", i)) state.comment--, i += 2;
      else i++;
    } else if (code.startsWith("{-", i)) {
      state.comment++, i += 2;
    } else if (c === '"') {
      i++;
      while (i < code.length && code[i] !== '"') i += code[i] === "\\" ? 2 : 1;
      i++;
    } else if (c === "'") {
      // 'x' or '\n' is a character literal; any other tick ('[], ''Name) is
      // a DataKinds or TemplateHaskell quote and is skipped on its own.
      if (code[i + 1] === "\\") {
        const end = code.indexOf("'", i + 2);
        i = end < 0 ? code.length : end + 1;
      } else {
        i += code[i + 2] === "'" ? 3 : 1;
      }
    } else if (kIdentifierStart.test(c)) {
      let j = i + 1;
      while (j < code.length && kIdentifierChar.test(code[j])) j++;
      yield { kind: "word", text: code.slice(i, j), index: i, depth };
      i = j;
    } else if ("([{".includes(c)) {
      depth++, i++;
    } else if (")]}".includes(c)) {
      depth--, i++;
    } else if (kSymbolChar.test(c)) {
      let j = i;
      while (j < code.length && kSymbolChar.test(code[j])) j++;
      const op = code.slice(i, j);
      if (/^--+$/.test(op)) {
        // Line comment (`-->` and friends are operators, not comments).
        const end = code.indexOf("\n", j);
        i = end < 0 ? code.length : end;
        continue;
      }
      yield { kind: "op", text: kUnicodeOps[op] ?? op, index: i, depth };
      i = j;
    } else {
      i++;
    }
  }
}

// --- Classifying statements --------------------------------------------------

type Kind = "declaration" | "signature" | "expression";

const kDeclarationKeywords =
  /^(data|newtype|type|class|instance|deriving|infix[lr]?)\b/;
// Keywords that start a statement GHCi must run on its own.
const kStatementKeywords = /^(import|let|if|case|do|where|module)\b/;
// Layout keywords: an `=` or `|` after one of these is inside an expression.
const kExpressionWords = new Set(["let", "case", "of", "if", "do"]);
// A type signature's left side: names or (operators), separated by commas.
const kSignatureNames =
  /^\s*(?:[\p{Ll}_][\p{L}\p{N}_']*|\([^)]*\))(?:\s*,\s*(?:[\p{Ll}_][\p{L}\p{N}_']*|\([^)]*\)))*\s*$/u;

/**
 * Is a statement a declaration (definition, `data`, `class`, pragma, ...), a
 * type signature, or something to run (expression, import, `let`, bind)?
 * The first top-level `=`, `|`, `::`, `<-`, `->` or `\` decides.
 */
export function statementKind(statement: string): Kind {
  const code = statement.trimStart();
  if (code.startsWith("{-#") || kDeclarationKeywords.test(code)) {
    return "declaration";
  }
  if (kStatementKeywords.test(code)) return "expression";
  for (const { kind, text, index, depth } of tokens(code)) {
    if (depth !== 0) continue;
    if (kind === "word") {
      if (kExpressionWords.has(text)) return "expression";
    } else if (text === "=" || text === "|") {
      return "declaration";
    } else if (text === "::") {
      return kSignatureNames.test(code.slice(0, index))
        ? "signature"
        : "expression";
    } else if (text === "<-" || text === "->" || text === "\\") {
      return "expression";
    }
  }
  return "expression";
}

function isCommentOnly(text: string): boolean {
  return text.replace(/\{-[\s\S]*?-\}/g, "").replace(/^\s*--.*$/gm, "")
    .trim() === "";
}

/**
 * Split a cell into top-level statements: each one's text, the line it starts
 * on, and whether it is raw GHCi input.
 */
function statements(
  code: string,
): { text: string; start: number; raw: boolean }[] {
  const result: { lines: string[]; start: number; raw: boolean }[] = [];
  let inUserBlock = false;
  const lexState = { comment: 0 };
  code.split("\n").forEach((line, lineIndex) => {
    const trimmed = line.trim();
    const current = result[result.length - 1];
    if (inUserBlock) {
      current.lines.push(line);
      inUserBlock = trimmed !== ":}";
      return;
    }
    if (trimmed === ":{") {
      // The user's own `:{ ... :}` block is passed through as written.
      result.push({ lines: [line], start: lineIndex, raw: true });
      inUserBlock = true;
      return;
    }
    const inComment = lexState.comment > 0;
    for (const _ of tokens(line, lexState)); // track block comments
    if (current && !current.raw && (inComment || /^(\s|$)/.test(line))) {
      // Indented, blank and block-comment lines continue a statement.
      current.lines.push(line);
    } else {
      result.push({ lines: [line], start: lineIndex, raw: false });
    }
  });
  // Close a user block the cell left open, so it cannot swallow what follows.
  if (inUserBlock) result[result.length - 1].lines.push(":}");
  return result.map(({ lines, start, raw }) => ({
    text: lines.join("\n").replace(/\s+$/, ""),
    start,
    raw,
  }));
}

/**
 * Split one cell's Haskell code into chunks GHCi runs as units.
 *
 * A statement starts at every non-blank line in column 0; indented and blank
 * lines continue it. Comments go with the code that follows them. Consecutive declarations are sent together in one
 * `:{ ... :}` block, as in a source file, so signatures, equations, guards and
 * mutually recursive functions stay together. A type signature joins them only
 * if a declaration follows; otherwise it is run, like `maxBound :: Int`. Other
 * statements are sent on their own. The user's own `:{ ... :}` blocks are
 * passed through unchanged.
 *
 * The chunks' `code` covers every line of the cell, in order.
 */
export function ghciChunks(code: string): GhciChunk[] {
  const parts = statements(code).filter(({ text }) => text !== "");
  const kinds = parts.map(({ text, raw }): Kind | "raw" | "comment" =>
    raw ? "raw" : isCommentOnly(text) ? "comment" : statementKind(text)
  );
  // Does a declaration follow index i, skipping signatures and comments?
  const declarationFollows = (i: number) => {
    for (let j = i + 1; j < kinds.length; j++) {
      if (kinds[j] === "declaration") return true;
      if (kinds[j] !== "signature" && kinds[j] !== "comment") return false;
    }
    return false;
  };

  // Each chunk's GHCi input and the cell line it starts on.
  const chunks: { input: string; start: number }[] = [];
  let declarations: { text: string; start: number }[] = [];
  let comments: { text: string; start: number }[] = [];
  const flush = () => {
    if (declarations.length > 0) {
      chunks.push({
        input: block(declarations.map((d) => d.text).join("\n")),
        start: declarations[0].start,
      });
    }
    declarations = [];
  };
  parts.forEach((part, i) => {
    const kind = kinds[i];
    if (kind === "comment") {
      // Held until the next statement, which the comment introduces.
      comments.push(part);
      return;
    }
    if (
      kind === "declaration" || (kind === "signature" && declarationFollows(i))
    ) {
      declarations.push(...comments, part);
    } else {
      flush();
      const text = [...comments, part].map((p) => p.text).join("\n");
      chunks.push({
        input: kind === "raw" && !comments.length ? text : block(text),
        start: (comments[0] ?? part).start,
      });
    }
    comments = [];
  });
  flush();
  // Trailing comments need no GHCi input (their lines still show with the
  // chunk before them), unless the cell is nothing but comments.
  if (chunks.length === 0 && comments.length > 0) {
    chunks.push({ input: "", start: comments[0].start });
  }

  // Give each chunk the source lines up to the next chunk; the first chunk
  // also takes any lines before it.
  const lines = code.split("\n");
  return chunks.map(({ input }, i) => ({
    code: lines
      .slice(i === 0 ? 0 : chunks[i].start, chunks[i + 1]?.start)
      .join("\n"),
    input,
  }));
}

/**
 * Group a cell's chunk results for showing output next to its code: each
 * group ends with a chunk that shows something, and chunks that show nothing
 * (declarations, or warnings when they are hidden) join the group after them.
 * Trailing chunks that show nothing form a last group of their own, so code
 * never appears above output it did not produce.
 */
export function interleave(
  chunks: ChunkResult[],
  showWarnings: boolean,
): ChunkResult[][] {
  const groups: ChunkResult[][] = [[]];
  for (const chunk of chunks) {
    groups[groups.length - 1].push(chunk);
    if (chunk.stdout || chunk.failed || (showWarnings && chunk.stderr)) {
      groups.push([]);
    }
  }
  return groups.filter((group) => group.length > 0);
}

/** One cell's code as GHCi input. */
export function toGhciInput(code: string): string {
  return ghciChunks(code).map((chunk) => chunk.input).join("\n");
}

/** Wrap multi-line input in `:{ ... :}`; single lines go to GHCi as they are. */
function block(text: string): string {
  return text.includes("\n") ? `:{\n${text}\n:}` : text;
}

// --- The GHCi script and its output -------------------------------------------

/**
 * Build a GHCi script: prompt suppression, then each chunk followed by a
 * marker line on both stdout and stderr so output can be split per chunk.
 */
export function ghciScript(chunks: GhciChunk[], marker: string): string {
  const quoted = JSON.stringify(marker);
  const lines = [':set prompt ""', ':set prompt-cont ""'];
  for (const chunk of chunks) {
    lines.push(
      chunk.input,
      `System.IO.hPutStrLn System.IO.stdout ${quoted}`,
      `System.IO.hPutStrLn System.IO.stderr ${quoted}`,
    );
  }
  return lines.join("\n") + "\n";
}

/**
 * Split one output stream into `count` per-chunk pieces. Pieces for chunks GHCi
 * never reached (it crashed or exited early) come back empty.
 */
export function splitOutput(
  output: string,
  marker: string,
  count: number,
): string[] {
  const parts = output.split(marker + "\n");
  return Array.from({ length: count }, (_, i) => parts[i] ?? "");
}

/** Does GHC stderr text contain an error or an uncaught exception? */
export function hasGhciError(stderr: string): boolean {
  return /^\S.*: error:/m.test(stderr) || stderr.includes("*** Exception:");
}

// --- Running GHC ---------------------------------------------------------------

/** Run a command with no stdin, capturing both output streams. */
async function run(
  cmd: string,
  args: string[],
  cwd: string,
): Promise<{ stdout: string; stderr: string; success: boolean; code: number }> {
  let output: Deno.CommandOutput;
  try {
    output = await new Deno.Command(cmd, { args, cwd, stdin: "null" }).output();
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      throw new Error(
        `'${cmd}' was not found on your PATH. The Haskell engine needs GHC: ` +
          "install it from https://www.haskell.org/ghcup/ and try again.",
      );
    }
    throw error;
  }
  const decoder = new TextDecoder();
  return {
    stdout: decoder.decode(output.stdout),
    stderr: decoder.decode(output.stderr),
    success: output.success,
    code: output.code,
  };
}

/**
 * Run cells in one GHCi session, so definitions carry from cell to cell.
 * Returns, for each cell, what each of its chunks printed.
 * `tempDir` holds the generated script; `cwd` is where the code runs.
 */
export async function runGhci(
  cells: string[],
  cwd: string,
  tempDir: string,
): Promise<ChunkResult[][]> {
  const cellChunks = cells.map(ghciChunks);
  const chunks = cellChunks.flat();
  if (chunks.length === 0) return cellChunks.map(() => []);
  const marker = `<<<quarto-haskell-${crypto.randomUUID()}>>>`;
  // The script is a file, not stdin, so code that reads stdin cannot eat it.
  const script = await Deno.makeTempFile({ dir: tempDir, suffix: ".ghci" });
  await Deno.writeTextFile(script, ghciScript(chunks, marker));
  const { stdout, stderr } = await run(
    "ghci",
    ["-ignore-dot-ghci", "-v0", "-ghci-script", script],
    cwd,
  );
  const finished = stdout.split(marker + "\n").length - 1;
  const outs = splitOutput(stdout, marker, chunks.length);
  const errs = splitOutput(stderr, marker, chunks.length);
  const results: ChunkResult[] = chunks.map(({ code }, i) => {
    if (i >= finished) {
      // GHCi quit (`:quit`, or a crash) before reaching the end of this chunk.
      const err = `${errs[i]}GHCi exited before this code finished.\n`;
      return { code, stdout: outs[i], stderr: err, failed: true };
    }
    const failed = hasGhciError(errs[i]);
    return { code, stdout: outs[i], stderr: errs[i], failed };
  });
  // Regroup the flat chunk results by cell.
  let next = 0;
  return cellChunks.map((c) => results.slice(next, next += c.length));
}

/** Run one cell as a complete program with runghc. */
export async function runRunghc(
  code: string,
  cwd: string,
  tempDir: string,
): Promise<CellResult> {
  const file = await Deno.makeTempFile({ dir: tempDir, suffix: ".hs" });
  await Deno.writeTextFile(file, code);
  const { stdout, stderr, success, code: exitCode } = await run(
    "runghc",
    [file],
    cwd,
  );
  // Show the program as Main.hs rather than its temporary path.
  let err = stderr.replaceAll(file, "Main.hs");
  if (!success && err === "") err = `runghc exited with code ${exitCode}.\n`;
  return { stdout, stderr: err, failed: !success };
}
