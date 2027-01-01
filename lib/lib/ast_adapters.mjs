import { Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { extname } from 'node:path';
import { canonicalDigest, compareCodeUnits, isPlainObject } from './canonical_json.mjs';
import { buildSanitizedEnv } from './subprocess_env.mjs';

const adapterSchema = 'aegis.ast_adapter.v1';
const maxStdoutBytes = 8_388_608;
const maxSymbolsPerFile = 2048;
const maxImportsPerFile = 512;
const maxIdentifiersPerFile = 4096;
const maxLinesPerIdentifier = 256;
const maxNameLength = 128;
export const maxSignatureLength = 4096;
export const maxDocCommentLength = 1024;
const defaultPythonTimeoutMs = 5_000;
const defaultExternalTimeoutMs = 5_000;
const probeTimeoutMs = 2_000;

export const jsTsExtensions = new Set([
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs',
]);

export const executableCodeExtensionPattern = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go|rs)$/u;

const pythonExtensions = new Set(['.py', '.pyi']);

// Seleção lazy de linguagens AST: `null` = automático pela extensão presente;
// lista = só essas linguagens nativas carregam/executam. JavaScript usa o
// parser oficial TypeScript, por isso js/javascript normalizam p/ typescript.
const astLanguageAliases = new Map([
  ['typescript', 'typescript'], ['ts', 'typescript'],
  ['javascript', 'typescript'], ['js', 'typescript'],
  ['python', 'python'], ['py', 'python'],
]);

/** @param {unknown} raw @returns {string[] | null} */
export function normalizeAstLanguages(raw) {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) throw new Error('invalid_project_config:astLanguages');
  const out = new Set();
  for (const item of raw) {
    const id = typeof item === 'string' ? astLanguageAliases.get(item.trim().toLowerCase()) : undefined;
    if (!id) throw new Error(`invalid_project_config:astLanguages:${String(item)}`);
    out.add(id);
  }
  return [...out].sort(compareCodeUnits);
}

/** @param {string} filePath @returns {'typescript' | 'python' | null} */
export function astLanguageForPath(filePath) {
  const ext = extname(String(filePath ?? '')).toLowerCase();
  if (jsTsExtensions.has(ext)) return 'typescript';
  if (pythonExtensions.has(ext)) return 'python';
  return null;
}

/** @param {Iterable<string>} paths @returns {string[]} */
export function detectAstLanguages(paths) {
  const found = new Set();
  for (const p of paths ?? []) {
    const lang = astLanguageForPath(p);
    if (lang) found.add(lang);
  }
  return [...found].sort(compareCodeUnits);
}

/** @param {string[] | null | undefined} selected @param {string} language */
export function isAstLanguageEnabled(selected, language) {
  const normalized = normalizeAstLanguages(selected);
  return normalized === null || normalized.includes(language);
}

const knownNonJsCodeExtensions = new Set([
  '.py', '.pyi', '.go', '.rs', '.sh', '.bash', '.rb', '.php',
  '.java', '.kt', '.c', '.cc', '.cpp', '.h', '.hpp', '.cs', '.swift',
]);

const allowedSymbolKinds = new Set([
  'FUNCTION', 'CLASS', 'INTERFACE', 'TYPE_ALIAS', 'ENUM', 'CONST', 'VARIABLE',
]);

const astSubprocessEnvOverrides = Object.freeze({
  PYTHONDONTWRITEBYTECODE: '1',
  PYTHONUTF8: '1',
});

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

ROUTE_METHODS = {"get", "post", "put", "patch", "delete", "head", "options", "websocket"}

def decorator_lines(node):
    lines = []
    for dec in node.decorator_list:
        dotted = pure_ref_key(dec.func if isinstance(dec, ast.Call) else dec) or ""
        leaf = dotted.split(".")[-1].lower() if dotted else ""
        if leaf in ROUTE_METHODS:
            continue
        lines.append("@" + unparse_safe(dec))
    return lines

def format_fn_sig(node):
    prefix = "async def" if isinstance(node, ast.AsyncFunctionDef) else "def"
    args_s = unparse_safe(node.args)
    ret_s = f" -> {unparse_safe(node.returns)}" if node.returns is not None else ""
    head = f"{prefix} {node.name}({args_s}){ret_s}:"
    decs = decorator_lines(node)
    return ("\\n".join(decs + [head]) if decs else head)[:MAX_SIG]

def class_kind(node):
    leaves = {(pure_ref_key(b) or "").split(".")[-1] for b in node.bases}
    if leaves & {"Protocol", "TypedDict"}:
        return "INTERFACE"
    if leaves & {"Enum", "IntEnum", "StrEnum", "Flag", "IntFlag"}:
        return "ENUM"
    return "CLASS"

def format_class_sig(node):
    bases = [unparse_safe(b) for b in node.bases]
    header = f"class {node.name}({', '.join(bases)}):" if bases else f"class {node.name}:"
    methods = model_fields(node)
    for item in node.body:
        if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if not item.name.startswith("_") or item.name == "__init__":
                methods.append("\\n".join("  " + line for line in format_fn_sig(item).split("\\n")))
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



def route_prefix(node):
    parts = []
    for dec in node.decorator_list:
        if not isinstance(dec, ast.Call) or not dec.args:
            continue
        dotted = pure_ref_key(dec.func) or ""
        method = dotted.split(".")[-1].lower() if dotted else ""
        first = dec.args[0]
        if method in ROUTE_METHODS and isinstance(first, ast.Constant) and isinstance(first.value, str):
            parts.append(f"{method.upper()} {first.value}")
    return " ".join(parts)

def model_fields(node):
    fields = []
    for item in node.body:
        if isinstance(item, ast.AnnAssign) and isinstance(item.target, ast.Name) and not item.target.id.startswith("_"):
            fields.append(f"  {item.target.id}: {unparse_safe(item.annotation)}")
    return fields

def check_fn_annotations(node, label, path, violations, require_return=True):
    if require_return and node.returns is None:
        violations.append(f"python: funcao publica '{label}' sem anotacao de retorno em {path}:L{node.lineno}")
    args = list(node.args.posonlyargs) + list(node.args.args) + list(node.args.kwonlyargs)
    if node.args.vararg is not None:
        args.append(node.args.vararg)
    if node.args.kwarg is not None:
        args.append(node.args.kwarg)
    for arg in args:
        if arg.arg not in ("self", "cls") and arg.annotation is None:
            violations.append(f"python: parametro '{arg.arg}' de '{label}' sem anotacao em {path}:L{node.lineno}")

def extract_rule_violations(tree, path):
    violations = []
    for node in ast.walk(tree):
        if isinstance(node, ast.ExceptHandler):
            if node.type is None:
                violations.append(f"python: except nu proibido em {path}:L{node.lineno} (capture excecao especifica)")
            if is_empty_py_body(node.body):
                violations.append(f"python: except vazio proibido em {path}:L{node.lineno} (trate ou relance, sem pass silencioso)")
        elif isinstance(node, ast.ImportFrom):
            for alias in node.names:
                if alias.name == "*":
                    violations.append(f"python: import curinga proibido em {path}:L{node.lineno} (importe nomes explicitos)")
    for stmt in tree.body:
        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)) and not stmt.name.startswith(("_", "test_")):
            check_fn_annotations(stmt, stmt.name, path, violations)
        elif isinstance(stmt, ast.ClassDef) and not stmt.name.startswith("_"):
            for member in stmt.body:
                if not isinstance(member, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    continue
                if member.name == "__init__":
                    check_fn_annotations(member, f"{stmt.name}.__init__", path, violations, require_return=False)
                elif not member.name.startswith("_"):
                    check_fn_annotations(member, f"{stmt.name}.{member.name}", path, violations)
    for node in ast.walk(tree):
        if isinstance(node, ast.Name) and node.id == "Any":
            violations.append(f"python: Any explicito proibido em {path}:L{node.lineno} (equivalente a any em TS)")
        elif isinstance(node, ast.Attribute) and node.attr == "Any":
            violations.append(f"python: Any explicito proibido em {path}:L{node.lineno} (equivalente a any em TS)")
        elif isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id in ("eval", "exec", "print"):
            violations.append(f"python: {node.func.id}() proibido em produto em {path}:L{node.lineno}")
        elif isinstance(node, ast.Call) and (pure_ref_key(node.func) or "").split(".")[-1] == "cast":
            violations.append(f"python: cast() proibido em produto em {path}:L{node.lineno} (equivalente a as em TS; corrija o tipo)")
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            for default in list(node.args.defaults) + [d for d in node.args.kw_defaults if d is not None]:
                if isinstance(default, (ast.List, ast.Dict, ast.Set)):
                    violations.append(f"python: default mutavel em '{node.name}' em {path}:L{node.lineno} (use None)")
                elif isinstance(default, ast.Call) and isinstance(default.func, ast.Name) and default.func.id in ("list", "dict", "set"):
                    violations.append(f"python: default mutavel em '{node.name}' em {path}:L{node.lineno} (use None)")
    return violations

def is_type_alias_value(node):
    if isinstance(node, (ast.Subscript, ast.BinOp)):
        return True
    dotted = pure_ref_key(node) or ""
    return dotted.split(".")[-1] in ("Optional", "Union", "Literal", "Callable", "Iterable", "Mapping", "Sequence")

def assign_kind(target_name, value_node, ann_node=None):
    if ann_node is not None and (pure_ref_key(ann_node) or "").split(".")[-1] == "TypeAlias":
        return "TYPE_ALIAS"
    if target_name[:1].isupper() and value_node is not None and is_type_alias_value(value_node):
        return "TYPE_ALIAS"
    return "CONST"

def extract_symbols(tree, path=""):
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
                "signature": ((route_prefix(stmt) + " ") if route_prefix(stmt) else "") + format_fn_sig(stmt),
            }
            if doc:
                entry["docComment"] = doc.strip()[:MAX_DOC]
            symbols.append(entry)
        elif isinstance(stmt, ast.ClassDef):
            doc = ast.get_docstring(stmt)
            entry = {
                "name": stmt.name,
                "kind": class_kind(stmt),
                "startLine": stmt.lineno,
                "endLine": stmt.end_lineno or stmt.lineno,
                "exported": is_exported(stmt.name),
                "signature": format_class_sig(stmt),
            }
            if doc:
                entry["docComment"] = doc.strip()[:MAX_DOC]
            symbols.append(entry)
            for member in stmt.body:
                if isinstance(member, (ast.FunctionDef, ast.AsyncFunctionDef)) and not member.name.startswith("_"):
                    symbols.append({
                        "name": f"{stmt.name}.{member.name}",
                        "kind": "FUNCTION",
                        "startLine": member.lineno,
                        "endLine": member.end_lineno or member.lineno,
                        "exported": is_exported(stmt.name),
                        "signature": ((route_prefix(member) + " ") if route_prefix(member) else "") + format_fn_sig(member),
                    })
        elif type(stmt).__name__ == "TypeAlias":
            symbols.append({
                "name": stmt.name.id,
                "kind": "TYPE_ALIAS",
                "startLine": stmt.lineno,
                "endLine": stmt.end_lineno or stmt.lineno,
                "exported": is_exported(stmt.name.id),
                "signature": f"type {stmt.name.id} = {unparse_safe(stmt.value)}"[:MAX_SIG],
            })
        elif isinstance(stmt, (ast.Import, ast.ImportFrom)):
            is_init = path.replace("\\\\", "/").endswith("__init__.py") or path.replace("\\\\", "/").endswith("__init__.pyi")
            if isinstance(stmt, ast.ImportFrom):
                spec = "." * (stmt.level or 0) + (stmt.module or "")
                for alias in stmt.names:
                    if alias.name == "*":
                        continue
                    public = alias.asname or alias.name
                    if (all_exports is not None and public in all_exports) or (all_exports is None and is_init and not public.startswith("_")):
                        sig = f"from {spec} import {alias.name}" + (f" as {alias.asname}" if alias.asname else "")
                        symbols.append({
                            "name": public,
                            "kind": "VARIABLE",
                            "startLine": stmt.lineno,
                            "endLine": stmt.end_lineno or stmt.lineno,
                            "exported": True,
                            "signature": sig[:MAX_SIG],
                        })
            else:
                for alias in stmt.names:
                    public = alias.asname or alias.name.split(".")[0]
                    if (all_exports is not None and public in all_exports) or (all_exports is None and is_init and alias.asname and not public.startswith("_")):
                        sig = f"import {alias.name}" + (f" as {alias.asname}" if alias.asname else "")
                        symbols.append({
                            "name": public,
                            "kind": "VARIABLE",
                            "startLine": stmt.lineno,
                            "endLine": stmt.end_lineno or stmt.lineno,
                            "exported": True,
                            "signature": sig[:MAX_SIG],
                        })
        elif isinstance(stmt, ast.Assign):
            for target in stmt.targets:
                if isinstance(target, ast.Name) and target.id != "__all__":
                    symbols.append({
                        "name": target.id,
                        "kind": assign_kind(target.id, stmt.value),
                        "startLine": stmt.lineno,
                        "endLine": stmt.end_lineno or stmt.lineno,
                        "exported": is_exported(target.id),
                        "signature": compact_const_sig(target.id, None, stmt.value),
                    })
        elif isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name) and stmt.target.id != "__all__":
            symbols.append({
                "name": stmt.target.id,
                "kind": assign_kind(stmt.target.id, stmt.value, stmt.annotation),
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
        return 0
    if is_empty_py_body(node.body):
        assertion_violations.append(f"teste vazio sem asserções ('{label}') em {path}:L{node.lineno}")
        return 0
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
    return valid_count

def extract_test_analysis(tree, path):
    only_violations = []
    assertion_violations = []
    active_titles = []
    valid_assertion_count = 0
    for stmt in tree.body:
        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)) and stmt.name.startswith("test_"):
            valid_assertion_count += inspect_py_test_fn(stmt, stmt.name, path, only_violations, assertion_violations, active_titles)
        elif isinstance(stmt, ast.ClassDef) and stmt.name.startswith("Test"):
            cls_skip = False
            for dec in stmt.decorator_list:
                if is_only_decorator(dec):
                    only_violations.append(f"uso de '@pytest.mark.only' proibido em {path}:L{dec.lineno}")
                if is_skip_decorator(dec):
                    cls_skip = True
            for member in stmt.body:
                if isinstance(member, (ast.FunctionDef, ast.AsyncFunctionDef)) and member.name.startswith("test_"):
                    valid_assertion_count += inspect_py_test_fn(member, f"{stmt.name}::{member.name}", path, only_violations, assertion_violations, active_titles, cls_skip)
    return {
        "activeTitles": active_titles,
        "onlyViolations": only_violations,
        "assertionViolations": assertion_violations,
        "validAssertionCount": valid_assertion_count,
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
            "symbols": extract_symbols(tree, path),
            "imports": extract_imports(tree),
            "identifiers": extract_identifiers(tree),
            "testAnalysis": extract_test_analysis(tree, path),
            "ruleViolations": extract_rule_violations(tree, path),
        }
    sys.stdout.write(json.dumps({"schema": "aegis.ast_adapter.v1", "files": out_files}))

if __name__ == "__main__":
    main()
`;


export const astAdapterVersion = `${adapterSchema}:${canonicalDigest(pythonAstScript).slice(0, 16)}`;

export function isReservedJsTsExtension(ext) {
  return typeof ext === 'string' && jsTsExtensions.has(ext.trim().toLowerCase());
}

/**
 * @param {unknown} value
 * @returns {value is number}
 */
function isPositiveInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function hasValidSymbolShape(raw) {
  if (!isPlainObject(raw)) return false;
  if (typeof raw['name'] !== 'string' || raw['name'].trim().length === 0) return false;
  if (typeof raw['kind'] !== 'string' || !allowedSymbolKinds.has(raw['kind'])) return false;
  const startLine = raw['startLine'];
  const endLine = raw['endLine'];
  if (!isPositiveInt(startLine) || !isPositiveInt(endLine) || endLine < startLine) return false;
  return typeof raw['exported'] === 'boolean' && typeof raw['signature'] === 'string';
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
    if (!isPlainObject(raw) || typeof raw['specifier'] !== 'string' || raw['specifier'].length === 0) return null;
    const rawNames = raw['names'] === undefined ? [] : raw['names'];
    if (!Array.isArray(rawNames) || !rawNames.every((n) => typeof n === 'string')) return null;
    imports.push({ specifier: raw['specifier'], names: [...rawNames] });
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
  const activeTitles = normalizeStringList(raw['activeTitles'], maxSymbolsPerFile);
  const onlyViolations = normalizeStringList(raw['onlyViolations'], maxSymbolsPerFile);
  const assertionViolations = normalizeStringList(raw['assertionViolations'], maxSymbolsPerFile);
  if (!activeTitles || !onlyViolations || !assertionViolations) return null;
  const rawCount = raw['validAssertionCount'];
  if (rawCount !== undefined && (typeof rawCount !== 'number' || !Number.isInteger(rawCount) || rawCount < 0)) {
    return null;
  }
  return { activeTitles, onlyViolations, assertionViolations, validAssertionCount: rawCount ?? 0 };
}

function normalizeFileAstEntry(filePath, raw) {
  if (!isPlainObject(raw) || typeof raw['ok'] !== 'boolean') return null;
  if (!raw['ok']) {
    return { ok: false, symbols: [], imports: [], identifiers: new Map(), testAnalysis: null, ruleViolations: [] };
  }
  const symbols = normalizeSymbolsList(filePath, raw['symbols']);
  const imports = normalizeImportsList(raw['imports']);
  const identifiers = normalizeIdentifiersMap(raw['identifiers']);
  const testAnalysis = normalizeTestAnalysis(raw['testAnalysis']);
  const ruleViolations = normalizeStringList(raw['ruleViolations'], maxSymbolsPerFile);
  if (!symbols || !imports || !identifiers || !ruleViolations) return null;
  if (raw['testAnalysis'] !== undefined && raw['testAnalysis'] !== null && !testAnalysis) return null;
  return { ok: true, symbols, imports, identifiers, testAnalysis, ruleViolations };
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
  if (!isPlainObject(parsed) || parsed['schema'] !== adapterSchema || !isPlainObject(parsed['files'])) {
    return null;
  }
  const normalized = new Map();
  for (const filePath of requestedPaths) {
    if (!Object.hasOwn(parsed['files'], filePath)) return null;
    const entry = normalizeFileAstEntry(filePath, parsed['files'][filePath]);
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
    env: buildSanitizedEnv(astSubprocessEnvOverrides),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  if (res.error || res.status !== 0) return null;
  return parseAdapterStdout(res.stdout, records.map((r) => r.path));
}


function resolveBatchTimeout(customTimeout, fallbackMs) {
  return Number.isInteger(customTimeout) && customTimeout > 0 ? customTimeout : fallbackMs;
}

/** @param {Array<{ path: string, text: string }>} sourceRecords @param {Record<string, string[]> | null} astAdapters @param {string[] | null | undefined} [astLanguages] */
function partitionRecordsByAdapter(sourceRecords, astAdapters, astLanguages = null) {
  const externalBatches = new Map();
  const pythonRecords = [];
  const degradedExtensions = new Set();
  const degradedPaths = new Map();

  for (const record of sourceRecords) {
    const ext = extname(record.path).toLowerCase();
    if (!ext || isReservedJsTsExtension(ext)) continue;
    if (pythonExtensions.has(ext) && !isAstLanguageEnabled(astLanguages, 'python')) {
      degradedExtensions.add(ext);
      degradedPaths.set(record.path, 'ast_language_not_selected');
    } else if (astAdapters && Object.hasOwn(astAdapters, ext)) {
      const list = externalBatches.get(ext) ?? [];
      list.push(record);
      externalBatches.set(ext, list);
    } else if (pythonExtensions.has(ext)) {
      pythonRecords.push(record);
    } else if (knownNonJsCodeExtensions.has(ext)) {
      degradedExtensions.add(ext);
      degradedPaths.set(record.path, 'no_ast_adapter');
    }
  }
  return { externalBatches, pythonRecords, degradedExtensions, degradedPaths };
}

function recordBatchOutcome(batchResult, records, state) {
  const exts = [...new Set(records.map((r) => extname(r.path).toLowerCase()))];
  if (!batchResult) {
    for (const ext of exts) state.degradedExtensions.add(ext);
    for (const record of records) state.degradedPaths.set(record.path, 'adapter_unavailable');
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
 *   astLanguages?: string[] | null,
 *   pythonBin?: string,
 *   timeoutMs?: number,
 * }} [options]
 */
export function analyzeFilesWithAstAdapters(sourceRecords, options = {}) {
  const astAdapters = isPlainObject(options.astAdapters) ? options.astAdapters : null;
  const { externalBatches, pythonRecords, degradedExtensions, degradedPaths } = partitionRecordsByAdapter(sourceRecords ?? [], astAdapters, options.astLanguages ?? null);
  const state = { byPath: new Map(), activeExtensions: new Set(), degradedExtensions, degradedPaths };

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

function degradedExtensionsFromRun(astAnalysis) {
  const degraded = new Set(astAnalysis?.degradedExtensions instanceof Set ? astAnalysis.degradedExtensions : []);
  if (astAnalysis?.degradedPaths instanceof Map) {
    for (const filePath of astAnalysis.degradedPaths.keys()) degraded.add(extname(filePath).toLowerCase());
  }
  return degraded;
}

/**
 * Retorna a lista ordenada de extensões de código não-JS/TS presentes no workspace
 * que permaneceram em modo degradado (sem adaptador AST ativo no ciclo).
 *
 * @param {string[]} observedTextPaths
 * @param {{
 *   astAnalysis?: { activeExtensions?: Set<string>, degradedExtensions?: Set<string>, degradedPaths?: Map<string, string> } | null,
 *   astAdapters?: Record<string, string[]> | null,
 * }} [options]
 */
export function getDegradedAstExtensions(observedTextPaths, { astAnalysis = null, astAdapters = null } = {}) {
  const ctx = {
    active: astAnalysis?.activeExtensions instanceof Set ? astAnalysis.activeExtensions : new Set(),
    degradedFromRun: degradedExtensionsFromRun(astAnalysis),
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
    env: buildSanitizedEnv(astSubprocessEnvOverrides),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return !res.error && res.status === 0;
}

/**
 * Diagnóstico determinístico da disponibilidade de adaptadores AST nativos e configurados.
 *
 * @param {{
 *   astAdapters?: Record<string, string[]> | null,
 *   astLanguages?: string[] | null,
 *   pythonBin?: string,
 *   timeoutMs?: number,
 * }} [options]
 */
export function probeAstAdapters(options = {}) {
  const pythonBin = resolveExecutableName(options.pythonBin, 'python3');
  const astLanguages = normalizeAstLanguages(options.astLanguages);
  const timeoutMs = resolveBatchTimeout(options.timeoutMs, probeTimeoutMs);
  const astAdapters = isPlainObject(options.astAdapters) ? options.astAdapters : null;
  const configured = astAdapters
    ? Object.keys(astAdapters).filter((ext) => !isReservedJsTsExtension(ext)).sort(compareCodeUnits)
    : [];
  return {
    // null = não sondado: linguagem fora da seleção não executa nem sonda.
    python: isAstLanguageEnabled(astLanguages, 'python')
      ? probeBinaryAvailable(pythonBin, ['-I', '--version'], timeoutMs)
      : null,
    astLanguages,
    configured,
  };
}
