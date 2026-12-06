import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { globSync } from 'glob';
import ts from 'typescript';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const esmDir = path.join(__dirname, 'dist', 'esm');

function resolveRelativeSpecifier(filePath, specifier) {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
    return null;
  }
  if (/\.(?:mjs|cjs|js|json)$/.test(specifier)) {
    return null;
  }

  const dir = path.dirname(filePath);
  const asFile = path.resolve(dir, `${specifier}.js`);
  if (fs.existsSync(asFile) && fs.statSync(asFile).isFile()) {
    return `${specifier}.js`;
  }

  const asDirIndex = path.resolve(dir, specifier, 'index.js');
  if (fs.existsSync(asDirIndex) && fs.statSync(asDirIndex).isFile()) {
    const clean = specifier.replace(/\/+$/, '');
    return `${clean}/index.js`;
  }

  throw new Error(
    `Cannot resolve ESM relative specifier "${specifier}" from ${path.relative(__dirname, filePath)}`,
  );
}

function rewriteFileSpecifiers(filePath) {
  const sourceText = fs.readFileSync(filePath, 'utf8');
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.ESNext,
    false,
    ts.ScriptKind.JS,
  );

  const edits = [];

  function recordLiteral(literal) {
    if (!ts.isStringLiteral(literal)) return;
    const rewritten = resolveRelativeSpecifier(filePath, literal.text);
    if (!rewritten) return;
    const quote = sourceText[literal.getStart(sourceFile)];
    edits.push({
      start: literal.getStart(sourceFile),
      end: literal.getEnd(),
      replacement: `${quote}${rewritten}${quote}`,
    });
  }

  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier) {
        recordLiteral(node.moduleSpecifier);
      }
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1
    ) {
      recordLiteral(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);

  if (edits.length === 0) return false;

  edits.sort((a, b) => b.start - a.start);
  let output = sourceText;
  for (const edit of edits) {
    output =
      output.slice(0, edit.start) + edit.replacement + output.slice(edit.end);
  }
  fs.writeFileSync(filePath, output);
  return true;
}

// Compute strongly connected components (Tarjan) of the relative ESM import graph
// so circular `__metadata("design:type", ImportedClass)` references do not hit
// ESM Temporal Dead Zone ReferenceErrors (matching CommonJS undefined behavior).
function findCycleGroups(files) {
  const adj = new Map();
  const importedFrom = new Map();

  for (const file of files) {
    const absFile = path.resolve(file);
    const code = fs.readFileSync(absFile, 'utf8');
    const sf = ts.createSourceFile(
      absFile,
      code,
      ts.ScriptTarget.ESNext,
      false,
      ts.ScriptKind.JS,
    );
    const deps = [];
    const bindings = new Map();

    ts.forEachChild(sf, (node) => {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        const spec = node.moduleSpecifier.text;
        if (!spec.startsWith('./') && !spec.startsWith('../')) return;
        const target = path.resolve(path.dirname(absFile), spec);
        deps.push(target);

        if (ts.isImportDeclaration(node) && node.importClause) {
          if (node.importClause.name) {
            bindings.set(node.importClause.name.text, target);
          }
          const nb = node.importClause.namedBindings;
          if (nb && ts.isNamedImports(nb)) {
            for (const el of nb.elements) {
              bindings.set(el.name.text, target);
            }
          }
        }
      }
    });

    adj.set(absFile, deps);
    importedFrom.set(absFile, bindings);
  }

  let nextIndex = 0;
  const indices = new Map();
  const lowlink = new Map();
  const stack = [];
  const onStack = new Set();
  const fileToScc = new Map();

  function strongConnect(v) {
    indices.set(v, nextIndex);
    lowlink.set(v, nextIndex);
    nextIndex++;
    stack.push(v);
    onStack.add(v);

    for (const w of adj.get(v) || []) {
      if (!adj.has(w)) continue;
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const scc = new Set();
      while (true) {
        const w = stack.pop();
        onStack.delete(w);
        scc.add(w);
        if (w === v) break;
      }
      if (scc.size > 1) {
        for (const member of scc) {
          fileToScc.set(member, scc);
        }
      }
    }
  }

  for (const file of adj.keys()) {
    if (!indices.has(file)) strongConnect(file);
  }

  return { fileToScc, importedFrom };
}

function guardCircularMetadata(filePath, circularNames) {
  const sourceText = fs.readFileSync(filePath, 'utf8');
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.ESNext,
    false,
    ts.ScriptKind.JS,
  );

  const edits = [];

  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === '__metadata' &&
      node.arguments.length === 2 &&
      ts.isStringLiteral(node.arguments[0]) &&
      node.arguments[0].text === 'design:type' &&
      ts.isIdentifier(node.arguments[1]) &&
      circularNames.has(node.arguments[1].text)
    ) {
      const ident = node.arguments[1];
      const name = ident.text;
      edits.push({
        start: ident.getStart(sourceFile),
        end: ident.getEnd(),
        replacement: `(() => { try { return ${name}; } catch { return void 0; } })()`,
      });
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);

  if (edits.length === 0) return false;

  edits.sort((a, b) => b.start - a.start);
  let output = sourceText;
  for (const edit of edits) {
    output =
      output.slice(0, edit.start) + edit.replacement + output.slice(edit.end);
  }
  fs.writeFileSync(filePath, output);
  return true;
}

const esmFiles = globSync(path.join(esmDir, '**/*.js'));
let rewrittenFiles = 0;
for (const file of esmFiles) {
  if (rewriteFileSpecifiers(file)) {
    rewrittenFiles++;
  }
}

const { fileToScc, importedFrom } = findCycleGroups(esmFiles);
let guardedFiles = 0;
for (const [file, scc] of fileToScc.entries()) {
  const bindings = importedFrom.get(file);
  const circularNames = new Set();
  for (const [name, target] of bindings.entries()) {
    if (scc.has(target)) circularNames.add(name);
  }
  if (circularNames.size > 0 && guardCircularMetadata(file, circularNames)) {
    guardedFiles++;
  }
}

fs.writeFileSync(
  path.join(esmDir, 'package.json'),
  JSON.stringify({ type: 'module', sideEffects: false }, null, 2) + '\n',
);

console.log(
  `✅ ESM finalized: ${rewrittenFiles}/${esmFiles.length} files rewritten, ${guardedFiles} circular-metadata files guarded + dist/esm/package.json written.`,
);
