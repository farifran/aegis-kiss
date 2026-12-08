import { Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import process from 'node:process';
import { compareCodeUnits } from './canonical_json.mjs';

const adapterSchema = 'aegis.ast_adapter.v1';
const maxStdoutBytes = 8_388_608;
const maxSymbolsPerFile = 2048;
const maxImportsPerFile = 512;
const maxIdentifiersPerFile = 4096;
const maxLinesPerIdentifier = 256;
const maxNameLength = 128;
const maxSignatureLength = 4096;
const maxDocCommentLength = 1024;
const defaultPythonTimeoutMs = 5_000;
const defaultGoTimeoutMs = 10_000;
const defaultExternalTimeoutMs = 5_000;
const probeTimeoutMs = 2_000;

const reservedJsTsExtensions = new Set([
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs',
]);

const pythonExtensions = new Set(['.py', '.pyi']);
const goExtensions = new Set(['.go']);

const knownNonJsCodeExtensions = new Set([
  '.py', '.pyi', '.go', '.rs', '.sh', '.bash', '.rb', '.php',
  '.java', '.kt', '.c', '.cc', '.cpp', '.h', '.hpp', '.cs', '.swift',
]);

const allowedSymbolKinds = new Set([
  'FUNCTION', 'CLASS', 'INTERFACE', 'TYPE_ALIAS', 'ENUM', 'CONST', 'VARIABLE',
]);

const allowedSubprocessEnvKeys = [
  'PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL',
  'GOCACHE', 'GOPATH', 'GOMODCACHE', 'SYSTEMROOT', 'PATHEXT',
];

const pythonAstScript = `
import ast
import json
import sys

MAX_CONST = 200
MAX_DOC = 1024
MAX_SIG = 4096

def unparse_safe(node):
    try:
        return ast.unparse(node)
    except Exception:
        return ""

def is_pure_literal(node):
    if isinstance(node, ast.Constant):
        return True
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.UAdd, ast.USub, ast.Not, ast.Invert)):
        return is_pure_literal(node.operand)
    if isinstance(node, (ast.List, ast.Tuple, ast.Set)):
        return all(is_pure_literal(el) for el in node.elts)
    if isinstance(node, ast.Dict):
        return all(k is not None and is_pure_literal(k) and is_pure_literal(v) for k, v in zip(node.keys, node.values))
    return False

def pure_ref_key(node):
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        base = pure_ref_key(node.value)
        return f"{base}.{node.attr}" if base else None
    return None

def is_same_pure_ref(left, right):
    lk = pure_ref_key(left)
    return lk is not None and lk == pure_ref_key(right)

def collect_all_exports(tree):
    exports = None
    for stmt in tree.body:
        target = None
        value = None
        is_aug = False
        if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and isinstance(stmt.targets[0], ast.Name):
            target = stmt.targets[0].id
            value = stmt.value
        elif isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name):
            target = stmt.target.id
            value = stmt.value
        elif isinstance(stmt, ast.AugAssign) and isinstance(stmt.target, ast.Name) and isinstance(stmt.op, ast.Add):
            target = stmt.target.id
            value = stmt.value
            is_aug = True
        if target != "__all__" or value is None:
            continue
        if isinstance(value, (ast.List, ast.Tuple, ast.Set)):
            names = [el.value for el in value.elts if isinstance(el, ast.Constant) and isinstance(el.value, str)]
            if len(names) == len(value.elts):
                if is_aug and exports is not None:
                    exports.update(names)
                elif not is_aug:
                    exports = set(names)
    return exports

def format_fn_sig(node):
    prefix = "async def" if isinstance(node, ast.AsyncFunctionDef) else "def"
    args_s = unparse_safe(node.args)
    ret_s = f" -> {unparse_safe(node.returns)}" if node.returns is not None else ""
    return f"{prefix} {node.name}({args_s}){ret_s}:"[:MAX_SIG]

def format_class_sig(node):
    bases = [unparse_safe(b) for b in node.bases]
    header = f"class {node.name}({', '.join(bases)}):" if bases else f"class {node.name}:"
    methods = []
    for item in node.body:
        if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if not item.name.startswith("_") or item.name == "__init__":
                methods.append(f"  {format_fn_sig(item)}")
    if methods:
        return (header + "\\n" + "\\n".join(methods))[:MAX_SIG]
    return header[:MAX_SIG]

def compact_const_sig(name, ann_node, value_node):
    ann = f": {unparse_safe(ann_node)}" if ann_node is not None else ""
    val = unparse_safe(value_node) if value_node is not None else ""
    raw = f"{name}{ann} = {val}" if value_node is not None else f"{name}{ann}"
    if len(raw) <= MAX_CONST:
        return raw
    compact_val = " ".join(val.split())
    budget = max(40, MAX_CONST - len(name) - len(ann) - 24)
    preview = compact_val[:budget] + f"... # {len(val)} chars" if len(compact_val) > budget else compact_val
    return f"{name}{ann} = {preview}"

def extract_symbols(tree):
    all_exports = collect_all_exports(tree)
    def is_exported(name):
        if all_exports is not None:
            return name in all_exports
        return not name.startswith("_")

    symbols = []
    for stmt in tree.body:
        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
            doc = ast.get_docstring(stmt)
            entry = {
                "name": stmt.name,
                "kind": "FUNCTION",
                "startLine": stmt.lineno,
                "endLine": stmt.end_lineno or stmt.lineno,
                "exported": is_exported(stmt.name),
                "signature": format_fn_sig(stmt),
            }
            if doc:
                entry["docComment"] = doc.strip()[:MAX_DOC]
            symbols.append(entry)
        elif isinstance(stmt, ast.ClassDef):
            doc = ast.get_docstring(stmt)
            entry = {
                "name": stmt.name,
                "kind": "CLASS",
                "startLine": stmt.lineno,
                "endLine": stmt.end_lineno or stmt.lineno,
                "exported": is_exported(stmt.name),
                "signature": format_class_sig(stmt),
            }
            if doc:
                entry["docComment"] = doc.strip()[:MAX_DOC]
            symbols.append(entry)
        elif isinstance(stmt, ast.Assign):
            for target in stmt.targets:
                if isinstance(target, ast.Name) and target.id != "__all__":
                    symbols.append({
                        "name": target.id,
                        "kind": "CONST",
                        "startLine": stmt.lineno,
                        "endLine": stmt.end_lineno or stmt.lineno,
                        "exported": is_exported(target.id),
                        "signature": compact_const_sig(target.id, None, stmt.value),
                    })
        elif isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name) and stmt.target.id != "__all__":
            symbols.append({
                "name": stmt.target.id,
                "kind": "CONST",
                "startLine": stmt.lineno,
                "endLine": stmt.end_lineno or stmt.lineno,
                "exported": is_exported(stmt.target.id),
                "signature": compact_const_sig(stmt.target.id, stmt.annotation, stmt.value),
            })
    return symbols

def extract_imports(tree):
    imports = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                imports.append({"specifier": alias.name, "names": []})
        elif isinstance(node, ast.ImportFrom):
            prefix = "." * (node.level or 0)
            mod = node.module or ""
            spec = f"{prefix}{mod}"
            names = [alias.name for alias in node.names if alias.name != "*"]
            if spec:
                imports.append({"specifier": spec, "names": names})
    return imports

def extract_identifiers(tree):
    by_name = {}
    def add(name, lineno):
        if not name or len(name) < 4 or not isinstance(lineno, int) or lineno < 1:
            return
        lines = by_name.setdefault(name, set())
        lines.add(lineno)

    for node in ast.walk(tree):
        if isinstance(node, ast.Name):
            add(node.id, getattr(node, "lineno", None))
        elif isinstance(node, ast.Attribute):
            add(node.attr, getattr(node, "lineno", None))
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            add(node.name, getattr(node, "lineno", None))
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            ln = getattr(node, "lineno", None)
            for alias in node.names:
                if alias.name != "*":
                    add(alias.name.split(".")[-1], ln)
                if alias.asname:
                    add(alias.asname, ln)
    return {k: sorted(v) for k, v in by_name.items()}

def decorator_dotted_name(dec):
    node = dec.func if isinstance(dec, ast.Call) else dec
    return pure_ref_key(node) or ""

def is_only_decorator(dec):
    name = decorator_dotted_name(dec)
    return name == "only" or name.endswith(".only")

def is_skip_decorator(dec):
    name = decorator_dotted_name(dec).lower()
    return name in ("skip", "skipif", "skipunless") or name.endswith((".skip", ".skipif", ".skipunless"))

def classify_assert_stmt(stmt):
    expr = stmt.test
    if is_pure_literal(expr):
        return "tautology"
    if isinstance(expr, ast.Compare):
        all_ops = [expr.left] + list(expr.comparators)
        if all(is_pure_literal(op) for op in all_ops):
            return "tautology"
        if len(expr.ops) == 1 and isinstance(expr.ops[0], (ast.Eq, ast.Is)) and is_same_pure_ref(expr.left, expr.comparators[0]):
            return "tautology"
    return "ok"

def classify_call_assertion(call):
    dotted = pure_ref_key(call.func) or ""
    leaf = dotted.split(".")[-1] if dotted else ""
    if dotted in ("pytest.raises", "pytest.warns", "pytest.approx", "pytest.fail"):
        return "ok"
    if leaf in ("assertEqual", "assertIs") and len(call.args) >= 2:
        if (is_pure_literal(call.args[0]) and is_pure_literal(call.args[1])) or is_same_pure_ref(call.args[0], call.args[1]):
            return "tautology"
        return "ok"
    if leaf == "assertTrue" and len(call.args) >= 1:
        return "tautology" if is_pure_literal(call.args[0]) else "ok"
    if leaf.startswith("assert") and len(leaf) > 6:
        return "ok"
    if leaf.startswith(("assert_", "expect_", "verify_", "check_")):
        return "ok"
    return None

def is_empty_py_body(body):
    stmts = list(body)
    if stmts and isinstance(stmts[0], ast.Expr) and isinstance(stmts[0].value, ast.Constant) and isinstance(stmts[0].value.value, str):
        stmts = stmts[1:]
    if not stmts:
        return True
    for s in stmts:
        if isinstance(s, ast.Pass):
            continue
        if isinstance(s, ast.Expr) and isinstance(s.value, ast.Constant) and s.value.value is Ellipsis:
            continue
        return False
    return True

def inspect_py_test_fn(node, label, path, only_violations, assertion_violations, active_titles, inherited_skip=False):
    skipped = inherited_skip
    for dec in node.decorator_list:
        if is_only_decorator(dec):
            only_violations.append(f"uso de '@pytest.mark.only' proibido em {path}:L{dec.lineno}")
        if is_skip_decorator(dec):
            skipped = True
    if skipped:
        return
    if is_empty_py_body(node.body):
        assertion_violations.append(f"teste vazio sem asserções ('{label}') em {path}:L{node.lineno}")
        return
    active_titles.append(label)
    valid_count = 0
    tautology_count = 0
    for sub in ast.walk(node):
        if isinstance(sub, ast.Assert):
            kind = classify_assert_stmt(sub)
            if kind == "tautology":
                tautology_count += 1
                snippet = " ".join(unparse_safe(sub.test).split())[:60]
                assertion_violations.append(f"tautologia bilateral (assert {snippet}) em {path}:L{sub.lineno}")
            else:
                valid_count += 1
        elif isinstance(sub, ast.Call):
            kind = classify_call_assertion(sub)
            if kind == "tautology":
                tautology_count += 1
                snippet = " ".join(unparse_safe(sub).split())[:60]
                assertion_violations.append(f"tautologia bilateral ({snippet}) em {path}:L{sub.lineno}")
            elif kind == "ok":
                valid_count += 1
    if valid_count == 0 and tautology_count == 0:
        assertion_violations.append(f"teste sem asserção reconhecível ('{label}') em {path}:L{node.lineno}")

def extract_test_analysis(tree, path):
    only_violations = []
    assertion_violations = []
    active_titles = []
    for stmt in tree.body:
        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)) and stmt.name.startswith("test_"):
            inspect_py_test_fn(stmt, stmt.name, path, only_violations, assertion_violations, active_titles)
        elif isinstance(stmt, ast.ClassDef) and stmt.name.startswith("Test"):
            cls_skip = False
            for dec in stmt.decorator_list:
                if is_only_decorator(dec):
                    only_violations.append(f"uso de '@pytest.mark.only' proibido em {path}:L{dec.lineno}")
                if is_skip_decorator(dec):
                    cls_skip = True
            for member in stmt.body:
                if isinstance(member, (ast.FunctionDef, ast.AsyncFunctionDef)) and member.name.startswith("test_"):
                    inspect_py_test_fn(member, f"{stmt.name}::{member.name}", path, only_violations, assertion_violations, active_titles, cls_skip)
    return {
        "activeTitles": active_titles,
        "onlyViolations": only_violations,
        "assertionViolations": assertion_violations,
    }

def main():
    payload = json.loads(sys.stdin.read())
    out_files = {}
    for item in payload.get("files", []):
        path = item["path"]
        text = item["text"]
        try:
            tree = ast.parse(text, filename=path)
        except (SyntaxError, ValueError):
            out_files[path] = {"ok": False}
            continue
        out_files[path] = {
            "ok": True,
            "symbols": extract_symbols(tree),
            "imports": extract_imports(tree),
            "identifiers": extract_identifiers(tree),
            "testAnalysis": extract_test_analysis(tree, path),
        }
    sys.stdout.write(json.dumps({"schema": "aegis.ast_adapter.v1", "files": out_files}))

if __name__ == "__main__":
    main()
`;

const goAstScript = `package main

import (
	"bytes"
	"encoding/json"
	"go/ast"
	"go/format"
	"go/parser"
	"go/token"
	"io"
	"os"
	"sort"
	"strconv"
	"strings"
)

type InputFile struct {
	Path string \`json:"path"\`
	Text string \`json:"text"\`
}

type InputPayload struct {
	Schema   string      \`json:"schema"\`
	Language string      \`json:"language"\`
	Files    []InputFile \`json:"files"\`
}

type Symbol struct {
	Name       string \`json:"name"\`
	Kind       string \`json:"kind"\`
	StartLine  int    \`json:"startLine"\`
	EndLine    int    \`json:"endLine"\`
	Exported   bool   \`json:"exported"\`
	Signature  string \`json:"signature"\`
	DocComment string \`json:"docComment,omitempty"\`
}

type ImportEntry struct {
	Specifier string   \`json:"specifier"\`
	Names     []string \`json:"names"\`
}

type FileResult struct {
	Ok          bool             \`json:"ok"\`
	Symbols     []Symbol         \`json:"symbols,omitempty"\`
	Imports     []ImportEntry    \`json:"imports,omitempty"\`
	Identifiers map[string][]int \`json:"identifiers,omitempty"\`
}

type OutputPayload struct {
	Schema string                \`json:"schema"\`
	Files  map[string]FileResult \`json:"files"\`
}

func renderNode(fset *token.FileSet, node any) string {
	var buf bytes.Buffer
	if err := format.Node(&buf, fset, node); err != nil {
		return ""
	}
	return strings.TrimSpace(buf.String())
}

func funcSignature(fset *token.FileSet, d *ast.FuncDecl) string {
	clone := *d
	clone.Body = nil
	clone.Doc = nil
	return renderNode(fset, &clone)
}

func analyzeGoFile(path string, text string) FileResult {
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, path, text, parser.ParseComments)
	if err != nil {
		return FileResult{Ok: false}
	}
	symbols := []Symbol{}
	imports := []ImportEntry{}
	for _, decl := range file.Decls {
		switch d := decl.(type) {
		case *ast.FuncDecl:
			doc := ""
			if d.Doc != nil {
				doc = strings.TrimSpace(d.Doc.Text())
			}
			symbols = append(symbols, Symbol{
				Name:       d.Name.Name,
				Kind:       "FUNCTION",
				StartLine:  fset.Position(d.Pos()).Line,
				EndLine:    fset.Position(d.End()).Line,
				Exported:   ast.IsExported(d.Name.Name),
				Signature:  funcSignature(fset, d),
				DocComment: doc,
			})
		case *ast.GenDecl:
			for _, spec := range d.Specs {
				switch s := spec.(type) {
				case *ast.ImportSpec:
					unq, uerr := strconv.Unquote(s.Path.Value)
					if uerr == nil && unq != "" {
						imports = append(imports, ImportEntry{Specifier: unq, Names: []string{}})
					}
				case *ast.TypeSpec:
					kind := "TYPE_ALIAS"
					if _, ok := s.Type.(*ast.StructType); ok {
						kind = "CLASS"
					} else if _, ok := s.Type.(*ast.InterfaceType); ok {
						kind = "INTERFACE"
					}
					doc := ""
					if d.Doc != nil {
						doc = strings.TrimSpace(d.Doc.Text())
					}
					symbols = append(symbols, Symbol{
						Name:       s.Name.Name,
						Kind:       kind,
						StartLine:  fset.Position(s.Pos()).Line,
						EndLine:    fset.Position(s.End()).Line,
						Exported:   ast.IsExported(s.Name.Name),
						Signature:  "type " + renderNode(fset, s),
						DocComment: doc,
					})
				case *ast.ValueSpec:
					kind := "VARIABLE"
					kw := "var "
					if d.Tok == token.CONST {
						kind = "CONST"
						kw = "const "
					}
					for _, id := range s.Names {
						if id.Name == "_" {
							continue
						}
						symbols = append(symbols, Symbol{
							Name:      id.Name,
							Kind:      kind,
							StartLine: fset.Position(id.Pos()).Line,
							EndLine:   fset.Position(s.End()).Line,
							Exported:  ast.IsExported(id.Name),
							Signature: kw + renderNode(fset, s),
						})
					}
				}
			}
		}
	}

	idSets := map[string]map[int]struct{}{}
	ast.Inspect(file, func(n ast.Node) bool {
		if id, ok := n.(*ast.Ident); ok && len(id.Name) >= 4 {
			line := fset.Position(id.Pos()).Line
			if line > 0 {
				if idSets[id.Name] == nil {
					idSets[id.Name] = map[int]struct{}{}
				}
				idSets[id.Name][line] = struct{}{}
			}
		}
		return true
	})

	identifiers := map[string][]int{}
	for name, set := range idSets {
		lines := make([]int, 0, len(set))
		for ln := range set {
			lines = append(lines, ln)
		}
		sort.Ints(lines)
		identifiers[name] = lines
	}

	return FileResult{
		Ok:          true,
		Symbols:     symbols,
		Imports:     imports,
		Identifiers: identifiers,
	}
}

func main() {
	raw, err := io.ReadAll(os.Stdin)
	if err != nil {
		os.Exit(1)
	}
	var payload InputPayload
	if err := json.Unmarshal(raw, &payload); err != nil {
		os.Exit(1)
	}
	out := OutputPayload{
		Schema: "aegis.ast_adapter.v1",
		Files:  map[string]FileResult{},
	}
	for _, f := range payload.Files {
		out.Files[f.Path] = analyzeGoFile(f.Path, f.Text)
	}
	enc, err := json.Marshal(out)
	if err != nil {
		os.Exit(1)
	}
	_, _ = os.Stdout.Write(enc)
}
`;

export function isReservedJsTsExtension(ext) {
  return typeof ext === 'string' && reservedJsTsExtensions.has(ext.trim().toLowerCase());
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function buildSanitizedSubprocessEnv() {
  /** @type {Record<string, string>} */
  const env = {
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONUTF8: '1',
  };
  for (const key of allowedSubprocessEnvKeys) {
    const val = process.env[key];
    if (typeof val === 'string' && val.length > 0) {
      env[key] = val;
    }
  }
  return env;
}

function hasValidSymbolShape(raw) {
  if (!isPlainObject(raw)) return false;
  if (typeof raw.name !== 'string' || raw.name.trim().length === 0) return false;
  if (typeof raw.kind !== 'string' || !allowedSymbolKinds.has(raw.kind)) return false;
  if (!Number.isInteger(raw.startLine) || raw.startLine < 1) return false;
  if (!Number.isInteger(raw.endLine) || raw.endLine < raw.startLine) return false;
  return typeof raw.exported === 'boolean' && typeof raw.signature === 'string';
}

function normalizeDocComment(rawDoc) {
  if (rawDoc === undefined) return { valid: true, value: undefined };
  if (typeof rawDoc !== 'string') return { valid: false, value: undefined };
  const trimmed = rawDoc.trim();
  return { valid: true, value: trimmed.length > 0 ? trimmed.slice(0, maxDocCommentLength) : undefined };
}

function normalizeSymbolEntry(filePath, raw) {
  if (!hasValidSymbolShape(raw)) return null;
  const doc = normalizeDocComment(raw.docComment);
  if (!doc.valid) return null;
  return {
    path: filePath,
    name: raw.name.trim().slice(0, maxNameLength),
    kind: raw.kind,
    startLine: raw.startLine,
    endLine: raw.endLine,
    exported: raw.exported,
    signature: raw.signature.slice(0, maxSignatureLength),
    ...(doc.value ? { docComment: doc.value } : {}),
  };
}

function normalizeSymbolsList(filePath, rawSymbols) {
  if (!Array.isArray(rawSymbols) || rawSymbols.length > maxSymbolsPerFile) return null;
  const symbols = [];
  for (const raw of rawSymbols) {
    const sym = normalizeSymbolEntry(filePath, raw);
    if (!sym) return null;
    symbols.push(sym);
  }
  return symbols;
}

function normalizeImportsList(rawImports) {
  if (rawImports === undefined) return [];
  if (!Array.isArray(rawImports) || rawImports.length > maxImportsPerFile) return null;
  const imports = [];
  for (const raw of rawImports) {
    if (!isPlainObject(raw) || typeof raw.specifier !== 'string' || raw.specifier.length === 0) return null;
    const rawNames = raw.names === undefined ? [] : raw.names;
    if (!Array.isArray(rawNames) || !rawNames.every((n) => typeof n === 'string')) return null;
    imports.push({ specifier: raw.specifier, names: [...rawNames] });
  }
  return imports;
}

function normalizeIdentifierLinesList(rawLines) {
  if (!Array.isArray(rawLines) || rawLines.length > maxLinesPerIdentifier) return null;
  const set = new Set();
  for (const ln of rawLines) {
    if (!Number.isInteger(ln) || ln < 1) return null;
    set.add(ln);
  }
  return [...set].sort((a, b) => a - b);
}

function normalizeIdentifiersMap(rawIdentifiers) {
  const byName = new Map();
  if (rawIdentifiers === undefined) return byName;
  if (!isPlainObject(rawIdentifiers)) return null;
  const entries = Object.entries(rawIdentifiers);
  if (entries.length > maxIdentifiersPerFile) return null;
  for (const [name, rawLines] of entries) {
    if (name.length === 0 || name.length > maxNameLength) return null;
    const lines = normalizeIdentifierLinesList(rawLines);
    if (!lines) return null;
    if (lines.length > 0) byName.set(name, lines);
  }
  return byName;
}

function normalizeStringList(rawList, maxLen) {
  if (rawList === undefined) return [];
  if (!Array.isArray(rawList) || rawList.length > maxLen) return null;
  if (!rawList.every((item) => typeof item === 'string')) return null;
  return [...rawList];
}

function normalizeTestAnalysis(raw) {
  if (raw === undefined || raw === null) return null;
  if (!isPlainObject(raw)) return null;
  const activeTitles = normalizeStringList(raw.activeTitles, maxSymbolsPerFile);
  const onlyViolations = normalizeStringList(raw.onlyViolations, maxSymbolsPerFile);
  const assertionViolations = normalizeStringList(raw.assertionViolations, maxSymbolsPerFile);
  if (!activeTitles || !onlyViolations || !assertionViolations) return null;
  return { activeTitles, onlyViolations, assertionViolations };
}

function normalizeFileAstEntry(filePath, raw) {
  if (!isPlainObject(raw) || typeof raw.ok !== 'boolean') return null;
  if (!raw.ok) {
    return { ok: false, symbols: [], imports: [], identifiers: new Map(), testAnalysis: null };
  }
  const symbols = normalizeSymbolsList(filePath, raw.symbols);
  const imports = normalizeImportsList(raw.imports);
  const identifiers = normalizeIdentifiersMap(raw.identifiers);
  const testAnalysis = normalizeTestAnalysis(raw.testAnalysis);
  if (!symbols || !imports || !identifiers) return null;
  if (raw.testAnalysis !== undefined && raw.testAnalysis !== null && !testAnalysis) return null;
  return { ok: true, symbols, imports, identifiers, testAnalysis };
}

function parseAdapterStdout(stdout, requestedPaths) {
  if (typeof stdout !== 'string' || stdout.trim().length === 0) return null;
  if (Buffer.byteLength(stdout, 'utf8') > maxStdoutBytes) return null;
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed) || parsed.schema !== adapterSchema || !isPlainObject(parsed.files)) {
    return null;
  }
  const normalized = new Map();
  for (const filePath of requestedPaths) {
    if (!Object.hasOwn(parsed.files, filePath)) return null;
    const entry = normalizeFileAstEntry(filePath, parsed.files[filePath]);
    if (!entry) return null;
    normalized.set(filePath, entry);
  }
  return normalized;
}

function runSubprocessAdapter({ command, args, language, records, timeoutMs }) {
  const payload = JSON.stringify({
    schema: adapterSchema,
    language,
    files: records.map(({ path, text }) => ({ path, text })),
  });
  const res = spawnSync(command, args, {
    input: payload,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: maxStdoutBytes,
    env: buildSanitizedSubprocessEnv(),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  if (res.error || res.status !== 0) return null;
  return parseAdapterStdout(res.stdout, records.map((r) => r.path));
}

function runGoBatchAdapter(records, goBin, timeoutMs) {
  const tempDir = mkdtempSync(join(tmpdir(), 'aegis-go-ast-'));
  const mainGoPath = join(tempDir, 'main.go');
  try {
    writeFileSync(mainGoPath, goAstScript, 'utf8');
    return runSubprocessAdapter({
      command: goBin,
      args: ['run', mainGoPath],
      language: 'go',
      records,
      timeoutMs,
    });
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function resolveBatchTimeout(customTimeout, fallbackMs) {
  return Number.isInteger(customTimeout) && customTimeout > 0 ? customTimeout : fallbackMs;
}

function partitionRecordsByAdapter(sourceRecords, astAdapters) {
  const externalBatches = new Map();
  const pythonRecords = [];
  const goRecords = [];
  const degradedExtensions = new Set();

  for (const record of sourceRecords) {
    const ext = extname(record.path).toLowerCase();
    if (!ext || isReservedJsTsExtension(ext)) continue;
    if (astAdapters && Object.hasOwn(astAdapters, ext)) {
      const list = externalBatches.get(ext) ?? [];
      list.push(record);
      externalBatches.set(ext, list);
    } else if (pythonExtensions.has(ext)) {
      pythonRecords.push(record);
    } else if (goExtensions.has(ext)) {
      goRecords.push(record);
    } else if (knownNonJsCodeExtensions.has(ext)) {
      degradedExtensions.add(ext);
    }
  }
  return { externalBatches, pythonRecords, goRecords, degradedExtensions };
}

function recordBatchOutcome(batchResult, records, state) {
  const exts = [...new Set(records.map((r) => extname(r.path).toLowerCase()))];
  if (!batchResult) {
    for (const ext of exts) state.degradedExtensions.add(ext);
    return;
  }
  for (const ext of exts) state.activeExtensions.add(ext);
  for (const [filePath, entry] of batchResult.entries()) {
    state.byPath.set(filePath, entry);
  }
}

function resolveExecutableName(customBin, fallback) {
  return typeof customBin === 'string' && customBin.length > 0 ? customBin : fallback;
}

function runExternalAdapterBatches(externalBatches, astAdapters, timeoutMs, state) {
  const externalExts = [...externalBatches.keys()].sort(compareCodeUnits);
  for (const ext of externalExts) {
    const argv = astAdapters?.[ext];
    const records = externalBatches.get(ext);
    const extRes = Array.isArray(argv) && argv.length > 0
      ? runSubprocessAdapter({
        command: argv[0],
        args: argv.slice(1),
        language: ext.slice(1),
        records,
        timeoutMs,
      })
      : null;
    recordBatchOutcome(extRes, records, state);
  }
}

/**
 * Executa adaptadores AST em lote (1 subprocesso por linguagem/adaptador por invocação),
 * sem estado global mutável, retornando resultados normalizados e extensões ativas/degradadas.
 *
 * @param {Array<{ path: string, text: string }>} sourceRecords
 * @param {{
 *   astAdapters?: Record<string, string[]> | null,
 *   pythonBin?: string,
 *   goBin?: string,
 *   timeoutMs?: number,
 * }} [options]
 */
export function analyzeFilesWithAstAdapters(sourceRecords, options = {}) {
  const astAdapters = isPlainObject(options.astAdapters) ? options.astAdapters : null;
  const { externalBatches, pythonRecords, goRecords, degradedExtensions } = partitionRecordsByAdapter(sourceRecords ?? [], astAdapters);
  const state = { byPath: new Map(), activeExtensions: new Set(), degradedExtensions };

  if (pythonRecords.length > 0) {
    const pyRes = runSubprocessAdapter({
      command: resolveExecutableName(options.pythonBin, 'python3'),
      args: ['-I', '-c', pythonAstScript],
      language: 'python',
      records: pythonRecords,
      timeoutMs: resolveBatchTimeout(options.timeoutMs, defaultPythonTimeoutMs),
    });
    recordBatchOutcome(pyRes, pythonRecords, state);
  }

  if (goRecords.length > 0) {
    const goRes = runGoBatchAdapter(
      goRecords,
      resolveExecutableName(options.goBin, 'go'),
      resolveBatchTimeout(options.timeoutMs, defaultGoTimeoutMs),
    );
    recordBatchOutcome(goRes, goRecords, state);
  }

  runExternalAdapterBatches(
    externalBatches,
    astAdapters,
    resolveBatchTimeout(options.timeoutMs, defaultExternalTimeoutMs),
    state,
  );

  return state;
}

/**
 * Analisa um único arquivo via adaptador AST (para chamadas unitárias sem lote pré-calculado).
 *
 * @param {string} filePath
 * @param {string} text
 * @param {{
 *   astAdapters?: Record<string, string[]> | null,
 *   pythonBin?: string,
 *   goBin?: string,
 *   timeoutMs?: number,
 * }} [options]
 */
export function analyzeSingleFileWithAstAdapter(filePath, text, options = {}) {
  const analysis = analyzeFilesWithAstAdapters([{ path: filePath, text }], options);
  return analysis.byPath.get(filePath) ?? null;
}

function isTrackedDegradedExt(ext, { active, degradedFromRun, configured }) {
  if (!ext || isReservedJsTsExtension(ext) || active.has(ext)) return false;
  return knownNonJsCodeExtensions.has(ext)
    || degradedFromRun.has(ext)
    || Boolean(configured && Object.hasOwn(configured, ext));
}

/**
 * Retorna a lista ordenada de extensões de código não-JS/TS presentes no workspace
 * que permaneceram em modo degradado (sem adaptador AST ativo no ciclo).
 *
 * @param {string[]} observedTextPaths
 * @param {{
 *   astAnalysis?: { activeExtensions?: Set<string>, degradedExtensions?: Set<string> } | null,
 *   astAdapters?: Record<string, string[]> | null,
 * }} [options]
 */
export function getDegradedAstExtensions(observedTextPaths, { astAnalysis = null, astAdapters = null } = {}) {
  const ctx = {
    active: astAnalysis?.activeExtensions instanceof Set ? astAnalysis.activeExtensions : new Set(),
    degradedFromRun: astAnalysis?.degradedExtensions instanceof Set ? astAnalysis.degradedExtensions : new Set(),
    configured: isPlainObject(astAdapters) ? astAdapters : null,
  };
  const degraded = new Set();
  for (const filePath of observedTextPaths ?? []) {
    const ext = extname(filePath).toLowerCase();
    if (isTrackedDegradedExt(ext, ctx)) degraded.add(ext);
  }
  return [...degraded].sort(compareCodeUnits);
}

function probeBinaryAvailable(bin, args, timeoutMs) {
  const res = spawnSync(bin, args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    env: buildSanitizedSubprocessEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return !res.error && res.status === 0;
}

/**
 * Diagnóstico determinístico da disponibilidade de adaptadores AST nativos e configurados.
 *
 * @param {{
 *   astAdapters?: Record<string, string[]> | null,
 *   pythonBin?: string,
 *   goBin?: string,
 *   timeoutMs?: number,
 * }} [options]
 */
export function probeAstAdapters(options = {}) {
  const pythonBin = typeof options.pythonBin === 'string' && options.pythonBin.length > 0 ? options.pythonBin : 'python3';
  const goBin = typeof options.goBin === 'string' && options.goBin.length > 0 ? options.goBin : 'go';
  const timeoutMs = resolveBatchTimeout(options.timeoutMs, probeTimeoutMs);
  const astAdapters = isPlainObject(options.astAdapters) ? options.astAdapters : null;
  const configured = astAdapters
    ? Object.keys(astAdapters).filter((ext) => !isReservedJsTsExtension(ext)).sort(compareCodeUnits)
    : [];
  return {
    python: probeBinaryAvailable(pythonBin, ['-I', '--version'], timeoutMs),
    go: probeBinaryAvailable(goBin, ['version'], timeoutMs),
    configured,
  };
}
