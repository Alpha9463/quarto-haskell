// src/ghc.ts
var kSymbolChar = /[!#$%&*+./<=>?@\\^|\-~:∷→←⇒]/;
var kIdentifierStart = /[\p{L}_]/u;
var kIdentifierChar = /[\p{L}\p{N}_']/u;
var kUnicodeOps = {
  "\u2237": "::",
  "\u2192": "->",
  "\u2190": "<-"
};
function* tokens(code, state = {
  comment: 0
}) {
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
      if (code[i + 1] === "\\") {
        const end = code.indexOf("'", i + 2);
        i = end < 0 ? code.length : end + 1;
      } else {
        i += code[i + 2] === "'" ? 3 : 1;
      }
    } else if (kIdentifierStart.test(c)) {
      let j = i + 1;
      while (j < code.length && kIdentifierChar.test(code[j])) j++;
      yield {
        kind: "word",
        text: code.slice(i, j),
        index: i,
        depth
      };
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
        const end = code.indexOf("\n", j);
        i = end < 0 ? code.length : end;
        continue;
      }
      yield {
        kind: "op",
        text: kUnicodeOps[op] ?? op,
        index: i,
        depth
      };
      i = j;
    } else {
      i++;
    }
  }
}
var kDeclarationKeywords = /^(data|newtype|type|class|instance|deriving|infix[lr]?)\b/;
var kStatementKeywords = /^(import|let|if|case|do|where|module)\b/;
var kExpressionWords = /* @__PURE__ */ new Set([
  "let",
  "case",
  "of",
  "if",
  "do"
]);
var kSignatureNames = /^\s*(?:[\p{Ll}_][\p{L}\p{N}_']*|\([^)]*\))(?:\s*,\s*(?:[\p{Ll}_][\p{L}\p{N}_']*|\([^)]*\)))*\s*$/u;
function statementKind(statement) {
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
      return kSignatureNames.test(code.slice(0, index)) ? "signature" : "expression";
    } else if (text === "<-" || text === "->" || text === "\\") {
      return "expression";
    }
  }
  return "expression";
}
function isCommentOnly(text) {
  return text.replace(/\{-[\s\S]*?-\}/g, "").replace(/^\s*--.*$/gm, "").trim() === "";
}
function statements(code) {
  const result = [];
  let inUserBlock = false;
  const lexState = {
    comment: 0
  };
  code.split("\n").forEach((line, lineIndex) => {
    const trimmed = line.trim();
    const current = result[result.length - 1];
    if (inUserBlock) {
      current.lines.push(line);
      inUserBlock = trimmed !== ":}";
      return;
    }
    if (trimmed === ":{") {
      result.push({
        lines: [
          line
        ],
        start: lineIndex,
        raw: true
      });
      inUserBlock = true;
      return;
    }
    const inComment = lexState.comment > 0;
    for (const _ of tokens(line, lexState)) ;
    if (current && !current.raw && (inComment || /^(\s|$)/.test(line))) {
      current.lines.push(line);
    } else {
      result.push({
        lines: [
          line
        ],
        start: lineIndex,
        raw: false
      });
    }
  });
  if (inUserBlock) result[result.length - 1].lines.push(":}");
  return result.map(({ lines, start, raw }) => ({
    text: lines.join("\n").replace(/\s+$/, ""),
    start,
    raw
  }));
}
function ghciChunks(code) {
  const parts = statements(code).filter(({ text }) => text !== "");
  const kinds = parts.map(({ text, raw }) => raw ? "raw" : isCommentOnly(text) ? "comment" : statementKind(text));
  const declarationFollows = (i) => {
    for (let j = i + 1; j < kinds.length; j++) {
      if (kinds[j] === "declaration") return true;
      if (kinds[j] !== "signature" && kinds[j] !== "comment") return false;
    }
    return false;
  };
  const chunks = [];
  let declarations = [];
  let comments = [];
  const flush = () => {
    if (declarations.length > 0) {
      chunks.push({
        input: block(declarations.map((d) => d.text).join("\n")),
        start: declarations[0].start
      });
    }
    declarations = [];
  };
  parts.forEach((part, i) => {
    const kind = kinds[i];
    if (kind === "comment") {
      comments.push(part);
      return;
    }
    if (kind === "declaration" || kind === "signature" && declarationFollows(i)) {
      declarations.push(...comments, part);
    } else {
      flush();
      const text = [
        ...comments,
        part
      ].map((p) => p.text).join("\n");
      chunks.push({
        input: kind === "raw" && !comments.length ? text : block(text),
        start: (comments[0] ?? part).start
      });
    }
    comments = [];
  });
  flush();
  if (chunks.length === 0 && comments.length > 0) {
    chunks.push({
      input: "",
      start: comments[0].start
    });
  }
  const lines = code.split("\n");
  return chunks.map(({ input }, i) => ({
    code: lines.slice(i === 0 ? 0 : chunks[i].start, chunks[i + 1]?.start).join("\n"),
    input
  }));
}
function interleave(chunks, showWarnings) {
  const groups = [
    []
  ];
  for (const chunk of chunks) {
    groups[groups.length - 1].push(chunk);
    if (chunk.stdout || chunk.failed || showWarnings && chunk.stderr) {
      groups.push([]);
    }
  }
  return groups.filter((group) => group.length > 0);
}
function block(text) {
  return text.includes("\n") ? `:{
${text}
:}` : text;
}
function ghciScript(chunks, marker) {
  const quoted = JSON.stringify(marker);
  const lines = [
    ':set prompt ""',
    ':set prompt-cont ""'
  ];
  for (const chunk of chunks) {
    lines.push(chunk.input, `System.IO.hPutStrLn System.IO.stdout ${quoted}`, `System.IO.hPutStrLn System.IO.stderr ${quoted}`);
  }
  return lines.join("\n") + "\n";
}
function splitOutput(output, marker, count) {
  const parts = output.split(marker + "\n");
  return Array.from({
    length: count
  }, (_, i) => parts[i] ?? "");
}
function hasGhciError(stderr) {
  return /^\S.*: error:/m.test(stderr) || stderr.includes("*** Exception:");
}
async function run(cmd, args, cwd) {
  let output;
  try {
    output = await new Deno.Command(cmd, {
      args,
      cwd,
      stdin: "null"
    }).output();
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      throw new Error(`'${cmd}' was not found on your PATH. The Haskell engine needs GHC: install it from https://www.haskell.org/ghcup/ and try again.`);
    }
    throw error;
  }
  const decoder = new TextDecoder();
  return {
    stdout: decoder.decode(output.stdout),
    stderr: decoder.decode(output.stderr),
    success: output.success,
    code: output.code
  };
}
async function runGhci(cells, cwd, tempDir) {
  const cellChunks = cells.map(ghciChunks);
  const chunks = cellChunks.flat();
  if (chunks.length === 0) return cellChunks.map(() => []);
  const marker = `<<<quarto-haskell-${crypto.randomUUID()}>>>`;
  const script = await Deno.makeTempFile({
    dir: tempDir,
    suffix: ".ghci"
  });
  await Deno.writeTextFile(script, ghciScript(chunks, marker));
  const { stdout, stderr } = await run("ghci", [
    "-ignore-dot-ghci",
    "-v0",
    "-ghci-script",
    script
  ], cwd);
  const finished = stdout.split(marker + "\n").length - 1;
  const outs = splitOutput(stdout, marker, chunks.length);
  const errs = splitOutput(stderr, marker, chunks.length);
  const results = chunks.map(({ code }, i) => {
    if (i >= finished) {
      const err = `${errs[i]}GHCi exited before this code finished.
`;
      return {
        code,
        stdout: outs[i],
        stderr: err,
        failed: true
      };
    }
    const failed = hasGhciError(errs[i]);
    return {
      code,
      stdout: outs[i],
      stderr: errs[i],
      failed
    };
  });
  let next = 0;
  return cellChunks.map((c) => results.slice(next, next += c.length));
}
async function runRunghc(code, cwd, tempDir) {
  const file = await Deno.makeTempFile({
    dir: tempDir,
    suffix: ".hs"
  });
  await Deno.writeTextFile(file, code);
  const { stdout, stderr, success, code: exitCode } = await run("runghc", [
    file
  ], cwd);
  let err = stderr.replaceAll(file, "Main.hs");
  if (!success && err === "") err = `runghc exited with code ${exitCode}.
`;
  return {
    stdout,
    stderr: err,
    failed: !success
  };
}

// src/haskell.ts
var quarto;
var kEngineName = "haskell";
var kCellLanguage = "haskell";
var kModes = [
  "ghci",
  "runghc"
];
var haskellEngineDiscovery = {
  init: (quartoAPI) => {
    quarto = quartoAPI;
  },
  name: kEngineName,
  defaultExt: ".qmd",
  defaultYaml: () => [],
  defaultContent: () => [
    "```{" + kCellLanguage + "}",
    "sum [1 .. 10]",
    "```"
  ],
  validExtensions: () => [],
  claimsFile: (_file, _ext) => false,
  claimsLanguage: (language) => language.toLowerCase() === kCellLanguage,
  canFreeze: true,
  generatesFigures: false,
  launch: (_context) => {
    return {
      name: haskellEngineDiscovery.name,
      canFreeze: haskellEngineDiscovery.canFreeze,
      markdownForFile(file) {
        return Promise.resolve(quarto.mappedString.fromFile(file));
      },
      target: (file, _quiet, markdown) => {
        const md = markdown ?? quarto.mappedString.fromFile(file);
        const target = {
          source: file,
          input: file,
          markdown: md,
          metadata: quarto.markdownRegex.extractYaml(md.value)
        };
        return Promise.resolve(target);
      },
      partitionedMarkdown: (file) => {
        return Promise.resolve(quarto.markdownRegex.partition(Deno.readTextFileSync(file)));
      },
      execute,
      dependencies: (_options) => {
        return Promise.resolve({
          includes: {}
        });
      },
      postprocess: (_options) => Promise.resolve()
    };
  }
};
async function execute(options) {
  const chunks = await quarto.markdownRegex.breakQuartoMd(options.target.markdown);
  const nb = {
    cells: [],
    metadata: {
      kernelspec: {
        name: kEngineName,
        language: kCellLanguage,
        display_name: "Haskell"
      }
    },
    nbformat: 4,
    nbformat_minor: 5
  };
  const toRun = [];
  for (const cell of chunks.cells) {
    const isHaskell = typeof cell.cell_type === "object" && cell.cell_type.language.toLowerCase() === kCellLanguage;
    if (!isHaskell) {
      nb.cells.push({
        cell_type: cell.cell_type === "raw" ? "raw" : "markdown",
        metadata: {},
        source: nbLines(cell.sourceVerbatim.value)
      });
      continue;
    }
    const nbCell = {
      cell_type: "code",
      metadata: {},
      // Keep the `--|` option lines: Quarto reads cell options from them.
      source: nbLines((cell.sourceWithYaml ?? cell.source).value),
      execution_count: null,
      outputs: []
    };
    nb.cells.push(nbCell);
    if (cellOption(cell, options, "eval", true) !== false) {
      toRun.push({
        cell,
        nbCell,
        mode: cellMode(cell)
      });
    }
  }
  const ghciResults = await runGhci(toRun.filter((c) => c.mode === "ghci").map((c) => c.cell.source.value), options.cwd, options.tempDir);
  let ghciIndex = 0;
  let executionCount = 0;
  const pieces = /* @__PURE__ */ new Map();
  const continuations = /* @__PURE__ */ new Map();
  for (const haskellCell of toRun) {
    const chunks2 = haskellCell.mode === "ghci" ? ghciResults[ghciIndex++] : void 0;
    const result = chunks2 ? joinChunks(chunks2) : await runRunghc(haskellCell.cell.source.value, options.cwd, options.tempDir);
    haskellCell.nbCell.execution_count = ++executionCount;
    haskellCell.nbCell.outputs = toOutputs(haskellCell, result, options);
    if (chunks2 && interleaves(haskellCell.cell, options)) {
      const showWarnings = cellOption(haskellCell.cell, options, "warning", true) !== false;
      const groups = interleave(chunks2, showWarnings);
      if (groups.length > 1) {
        const split = splitCell(haskellCell, groups, options);
        pieces.set(haskellCell.nbCell, split.map((piece) => piece.cell));
        split.slice(1).forEach(({ cell, firstLine }) => continuations.set(cell.id, firstLine));
      }
    }
  }
  nb.cells = nb.cells.flatMap((c) => pieces.get(c) ?? [
    c
  ]);
  return await renderNotebook(nb, options, continuations);
}
function interleaves(cell, options) {
  const option = (name, defaultValue) => cellOption(cell, options, name, defaultValue);
  return option("results", "markup") !== "hold" && option("echo", true) === true && option("output", true) === true && option("output-location", void 0) === void 0 && typeof option("code-line-numbers", false) === "boolean" && cell.options?.["lst-label"] === void 0 && !quarto.format.isIpynbOutput(options.format.pandoc);
}
function splitCell(haskellCell, groups, options) {
  const { cell, nbCell } = haskellCell;
  let rawLine = 0;
  let cellLeading = 0;
  return groups.map((group, i) => {
    const raw = group.map((chunk) => chunk.code).join("\n");
    const leading = raw.match(/^(?:[ \t]*\n)*/)[0].split("\n").length - 1;
    if (i === 0) cellLeading = leading;
    const firstLine = rawLine + leading - cellLeading + 1;
    rawLine += raw.split("\n").length;
    const code = raw.split("\n").slice(leading).join("\n").trimEnd();
    const cellOptions = Object.entries(cell.options ?? {}).filter(([key]) => i === 0 || !(key === "label" || key.endsWith("-cap")));
    return {
      cell: {
        ...nbCell,
        // Continuation ids never reach the page: their div is merged away.
        id: i === 0 ? nbCell.id : `quarto-haskell-piece-${nbCell.execution_count}-${i}`,
        source: [
          // JSON is valid YAML, so option keys and values survive as they are.
          ...cellOptions.map(([k, v]) => `--| ${JSON.stringify(k)}: ${JSON.stringify(v)}
`),
          ...nbLines(code)
        ],
        outputs: toOutputs(haskellCell, joinChunks(group), options)
      },
      firstLine
    };
  });
}
function joinChunks(chunks) {
  return {
    stdout: chunks.map((c) => c.stdout).join(""),
    stderr: chunks.map((c) => c.stderr).join(""),
    failed: chunks.some((c) => c.failed)
  };
}
function nbLines(text) {
  return text.split(/(?<=\n)/);
}
function cellOption(cell, options, name, defaultValue) {
  return cell.options?.[name] ?? options.format.execute[name] ?? options.format.render[name] ?? defaultValue;
}
function cellMode(cell) {
  const mode = cell.options?.mode ?? "ghci";
  if (!kModes.includes(mode)) {
    throw new Error(`${cellLocation(cell)}: unknown mode '${mode}'. Use one of: ${kModes.join(", ")}.`);
  }
  return mode;
}
function cellLocation(cell) {
  const label = cell.options?.label ? ` '${cell.options.label}'` : "";
  return `Haskell cell${label} at line ${cell.cellStartLine}`;
}
function toOutputs({ cell, mode }, result, options) {
  if (result.failed && cellOption(cell, options, "error", false) !== true) {
    throw new Error(`${cellLocation(cell)} failed:

${result.stderr.trimEnd()}

Add \`--| error: true\` to the cell to show errors in the document.`);
  }
  const outputs = [];
  if (result.stdout) {
    outputs.push({
      output_type: "stream",
      name: "stdout",
      text: result.stdout
    });
  }
  if (result.stderr && result.failed) {
    outputs.push({
      output_type: "error",
      ename: "Error",
      evalue: mode === "ghci" ? "GHCi reported an error" : "runghc failed",
      traceback: [
        result.stderr.trimEnd()
      ]
    });
  } else if (result.stderr) {
    outputs.push({
      output_type: "stream",
      name: "stderr",
      text: result.stderr
    });
  }
  return outputs;
}
async function renderNotebook(nb, options, continuations) {
  const assets = quarto.jupyter.assets(options.target.input, options.format.pandoc.to);
  const result = await quarto.jupyter.toMarkdown(nb, {
    executeOptions: options,
    language: kCellLanguage,
    assets,
    execute: options.format.execute,
    keepHidden: options.format.render["keep-hidden"],
    toHtml: quarto.format.isHtmlCompatible(options.format),
    toLatex: quarto.format.isLatexOutput(options.format.pandoc),
    toMarkdown: quarto.format.isMarkdownOutput(options.format),
    toIpynb: quarto.format.isIpynbOutput(options.format.pandoc),
    toPresentation: quarto.format.isPresentationOutput(options.format.pandoc),
    preserveCodeCellYaml: options.format.render["produce-source-notebook"] === true
  });
  const cellsMd = [];
  for (const { id, markdown: markdown2 } of result.cellOutputs) {
    cellsMd.push(markdown2);
    const firstLine = continuations.get(id);
    if (firstLine !== void 0) mergeIntoPrevious(cellsMd, firstLine);
  }
  const markdown = [
    result.notebookOutputs?.prefix ?? "",
    ...cellsMd,
    result.notebookOutputs?.suffix ?? ""
  ].join("");
  return {
    engine: kEngineName,
    markdown,
    supporting: [],
    filters: [],
    pandoc: result.pandoc,
    preserve: result.htmlPreserve,
    postProcess: !!result.htmlPreserve && Object.keys(result.htmlPreserve).length > 0
  };
}
function mergeIntoPrevious(cellsMd, firstLine) {
  const closing = /\n:::\n+$/;
  const opening = /^::: \{.*\}\n/;
  const [prev, next] = cellsMd.slice(-2);
  if (!closing.test(prev ?? "") || !opening.test(next)) return;
  const body = next.replace(opening, "").replace(/^(`{3,} \{[^}\n]*\.cell-code[^}\n]*)\}/m, `$1 startFrom="${firstLine}"}`);
  cellsMd.splice(-2, 2, prev.replace(closing, "\n\n") + body);
}
var haskell_default = haskellEngineDiscovery;
export {
  haskell_default as default
};
