/*
 * ghc.ts
 *
 * Everything that talks to GHC: turning cell code into GHCi input, running
 * GHCi and runghc, and splitting their output back into per-cell results.
 * Nothing here depends on Quarto, so it can be tested on its own.
 */

/** What one cell printed, and whether it failed. */
export interface CellResult {
  stdout: string;
  stderr: string;
  failed: boolean;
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

const kDeclarationKeywords = /^(data|newtype|type|class|instance|deriving|infix[lr]?)\b/;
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

/** Split a cell into top-level statements, and whether each is raw GHCi input. */
function statements(code: string): { text: string; raw: boolean }[] {
  const result: { lines: string[]; raw: boolean }[] = [];
  let inUserBlock = false;
  const lexState = { comment: 0 };
  for (const line of code.split("\n")) {
    const trimmed = line.trim();
    const current = result[result.length - 1];
    if (inUserBlock) {
      current.lines.push(line);
      inUserBlock = trimmed !== ":}";
      continue;
    }
    if (trimmed === ":{") {
      // The user's own `:{ ... :}` block is passed through as written.
      result.push({ lines: [line], raw: true });
      inUserBlock = true;
      continue;
    }
    const inComment = lexState.comment > 0;
    for (const _ of tokens(line, lexState)); // track block comments
    if (current && !current.raw && (inComment || /^(\s|--|$)/.test(line))) {
      // Indented, blank, comment and block-comment lines continue a statement.
      current.lines.push(line);
    } else {
      result.push({ lines: [line], raw: false });
    }
  }
  // Close a user block the cell left open, so it cannot swallow what follows.
  if (inUserBlock) result[result.length - 1].lines.push(":}");
  return result.map(({ lines, raw }) => ({
    text: lines.join("\n").replace(/\s+$/, ""),
    raw,
  }));
}

/**
 * Convert one cell's Haskell code into input GHCi accepts.
 *
 * A statement starts at every non-blank line in column 0; indented, blank and
 * comment lines continue it. Consecutive declarations are sent together in one
 * `:{ ... :}` block, as in a source file, so signatures, equations, guards and
 * mutually recursive functions stay together. A type signature joins them only
 * if a declaration follows; otherwise it is run, like `maxBound :: Int`. Other
 * statements are sent on their own. The user's own `:{ ... :}` blocks are
 * passed through unchanged.
 */
export function toGhciInput(code: string): string {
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

  const chunks: string[] = [];
  let declarations: string[] = [];
  const flush = () => {
    if (declarations.length > 0) chunks.push(block(declarations.join("\n")));
    declarations = [];
  };
  parts.forEach(({ text }, i) => {
    const kind = kinds[i];
    const joins = kind === "declaration" ||
      (kind === "signature" && declarationFollows(i)) ||
      // A comment between declarations must not split them apart.
      (kind === "comment" && declarations.length > 0);
    if (joins) {
      declarations.push(text);
    } else {
      flush();
      chunks.push(kind === "raw" ? text : block(text));
    }
  });
  flush();
  return chunks.join("\n");
}

/** Wrap multi-line input in `:{ ... :}`; single lines go to GHCi as they are. */
function block(text: string): string {
  return text.includes("\n") ? `:{\n${text}\n:}` : text;
}

// --- The GHCi script and its output -------------------------------------------

/**
 * Build a GHCi script for a document: prompt suppression, then each cell
 * followed by a marker line on both stdout and stderr so output can be split.
 */
export function ghciScript(cells: string[], marker: string): string {
  const quoted = JSON.stringify(marker);
  const lines = [':set prompt ""', ':set prompt-cont ""'];
  for (const cell of cells) {
    lines.push(
      toGhciInput(cell),
      `System.IO.hPutStrLn System.IO.stdout ${quoted}`,
      `System.IO.hPutStrLn System.IO.stderr ${quoted}`,
    );
  }
  return lines.join("\n") + "\n";
}

/**
 * Split one output stream into `count` per-cell pieces. Pieces for cells GHCi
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
 * `tempDir` holds the generated script; `cwd` is where the code runs.
 */
export async function runGhci(
  cells: string[],
  cwd: string,
  tempDir: string,
): Promise<CellResult[]> {
  if (cells.length === 0) return [];
  const marker = `<<<quarto-haskell-${crypto.randomUUID()}>>>`;
  // The script is a file, not stdin, so code that reads stdin cannot eat it.
  const script = await Deno.makeTempFile({ dir: tempDir, suffix: ".ghci" });
  await Deno.writeTextFile(script, ghciScript(cells, marker));
  const { stdout, stderr } = await run(
    "ghci",
    ["-ignore-dot-ghci", "-v0", "-ghci-script", script],
    cwd,
  );
  const finished = stdout.split(marker + "\n").length - 1;
  const outs = splitOutput(stdout, marker, cells.length);
  const errs = splitOutput(stderr, marker, cells.length);
  return outs.map((out, i) => {
    if (i >= finished) {
      // GHCi quit (`:quit`, or a crash) before reaching the end of this cell.
      const err = `${errs[i]}GHCi exited before this cell finished.\n`;
      return { stdout: out, stderr: err, failed: true };
    }
    return { stdout: out, stderr: errs[i], failed: hasGhciError(errs[i]) };
  });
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
