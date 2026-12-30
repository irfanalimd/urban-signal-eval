// Local sandbox AST & contract preflight checker matching the examiner's exact policy rules.
import ts from "typescript";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const kitDir = resolve(here, "..");
const root = resolve(process.argv[2] || join(kitDir, "src"));
const modules = ["telemetry", "transit", "topology", "safety", "policy"];
const expectedFiles = [...modules.map(m => m + ".ts"), "types.ts"].sort();
const names = modules.map(name => join(root, name + ".ts"));
const allowed = new Set(("Math Number String Boolean Array Object Map Set Int32Array Float32Array Float64Array " +
  "Uint8Array Uint16Array Uint32Array JSON Error TypeError RangeError Infinity NaN undefined isFinite isNaN " +
  "parseInt parseFloat").split(" "));
const bannedProps = new Set(("constructor __proto__ prototype defineProperty defineProperties " +
  "getPrototypeOf setPrototypeOf getOwnPropertyDescriptor getOwnPropertyDescriptors " +
  "__defineGetter__ __defineSetter__ __lookupGetter__ __lookupSetter__ " +
  "localeCompare prepareStackTrace stackTraceLimit captureStackTrace " +
  "toLocaleString toLocaleLowerCase toLocaleUpperCase toLocaleDateString toLocaleTimeString").split(" "));
const safeMathMembers = new Set(("abs acos acosh asin asinh atan atan2 atanh cbrt ceil clz32 cos cosh " +
  "exp expm1 floor fround hypot imul log log10 log1p log2 max min pow round sign sin sinh sqrt " +
  "tan tanh trunc E LN10 LN2 LOG10E LOG2E PI SQRT1_2 SQRT2").split(" "));
const safeObjectMembers = new Set(("keys values entries fromEntries assign create freeze isFrozen hasOwn is").split(" "));
const safeJsonMembers = new Set(("parse stringify").split(" "));
const sensitiveBuiltinSyms = new Set([
  "Math", "ObjectConstructor", "JSON", "ErrorConstructor", "TypeErrorConstructor", "RangeErrorConstructor",
  "Error", "TypeError", "RangeError", "String", "Number", "Boolean",
]);
const primitiveMask = ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike |
  ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void | ts.TypeFlags.Never;
function isPrimitiveType(t) {
  if (t.isUnion()) return t.types.every(isPrimitiveType);
  return Boolean(t.flags & primitiveMask);
}
function isEmptyObjectType(t) {
  return Boolean(t.flags & ts.TypeFlags.Object) &&
    t.getProperties().length === 0 &&
    t.getStringIndexType() === undefined &&
    t.getNumberIndexType() === undefined &&
    t.getCallSignatures().length === 0 &&
    t.getConstructSignatures().length === 0;
}
function isErrorOrOpaqueType(t) {
  if (t.isUnion()) return t.types.some(isErrorOrOpaqueType);
  if (t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.NonPrimitive)) return true;
  if (isEmptyObjectType(t)) return true;
  const sym = t.getSymbol()?.getName() ?? "";
  return sym === "Error" || sym === "TypeError" || sym === "RangeError" ||
    sym === "ErrorConstructor" || sym === "TypeErrorConstructor" || sym === "RangeErrorConstructor";
}
function isStringOrOpaqueType(t) {
  if (t.isUnion()) return t.types.some(isStringOrOpaqueType);
  if (t.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.NonPrimitive)) return true;
  if (isEmptyObjectType(t)) return true;
  return (t.getSymbol()?.getName() ?? "") === "String";
}
function isEmptyObjLiteral(expr) {
  while (ts.isParenthesizedExpression(expr)) expr = expr.expression;
  return ts.isObjectLiteralExpression(expr) && expr.properties.length === 0;
}

const CONTRACT_SOURCE = [
  'import type { TopologyFrame, TelemetryModule, TransitModule, SafetyModule, PolicyModule, M1Output, M3Graph, EdgeId } from "./types";',
  'import { createTelemetry } from "./telemetry";',
  'import { createTransitTracker } from "./transit";',
  'import { createSafety } from "./safety";',
  'import { buildGraph, computeDynamicOffsets } from "./topology";',
  'import { createPolicy } from "./policy";',
  "const _m1: (t: TopologyFrame) => TelemetryModule = createTelemetry;",
  "const _m2: (t: TopologyFrame) => TransitModule = createTransitTracker;",
  "const _m3: (t: TopologyFrame) => M3Graph = buildGraph;",
  "const _offsets: (g: Readonly<M3Graph>, s: Readonly<M1Output>) => Readonly<Record<EdgeId, number>> = computeDynamicOffsets;",
  "const _m4: (t: TopologyFrame) => SafetyModule = createSafety;",
  "const _m5: (t: TopologyFrame, g: Readonly<M3Graph>) => PolicyModule = createPolicy;",
  "void [_m1, _m2, _m3, _offsets, _m4, _m5];",
].join("\n");

function folded(node) {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isTemplateExpression(node)) {
    let out = node.head.text;
    for (const span of node.templateSpans) {
      const part = folded(span.expression);
      if (part === undefined) return undefined;
      out += part + span.literal.text;
    }
    return out;
  }
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) ||
      ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node) ||
      ts.isNonNullExpression(node))
    return folded(node.expression);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const l = folded(node.left), r = folded(node.right);
    if (l !== undefined && r !== undefined) return l + r;
  }
}

const errors = [];
function fail(file, node, msg) {
  if (node && file) {
    const pos = file.getLineAndCharacterOfPosition(node.getStart(file));
    errors.push(`${file.fileName.replace(root + "/", "src/")}:${pos.line + 1}:${pos.character + 1} ${msg}`);
  } else {
    errors.push(`${file ? file.fileName.replace(root + "/", "src/") : "src"}: ${msg}`);
  }
}

// 1. Check exact file allowlist and canonical src/types.ts integrity.
const actualFiles = readdirSync(root).sort();
const extras = actualFiles.filter(f => !expectedFiles.includes(f));
const missing = expectedFiles.filter(f => !actualFiles.includes(f));
if (extras.length) {
  errors.push(`src: unexpected file(s) ${extras.join(", ")} — keep all controller code in the 5 module files (put extra tests in test/)`);
}
if (missing.length) {
  errors.push(`src: missing required file(s) ${missing.join(", ")}`);
}
const evalJsonPath = join(kitDir, "eval.json");
const typesPath = join(root, "types.ts");
let sizeLimit = 256 * 1024;
if (existsSync(evalJsonPath) && existsSync(typesPath)) {
  const evalSpec = JSON.parse(readFileSync(evalJsonPath, "utf8"));
  if (evalSpec.limits?.sourceBytes) sizeLimit = evalSpec.limits.sourceBytes;
  const typesSha = createHash("sha256").update(readFileSync(typesPath)).digest("hex");
  if (evalSpec.typesSha256 && typesSha !== evalSpec.typesSha256) {
    errors.push("src/types.ts: modified from canonical contract — restore it with `git checkout -- src/types.ts`");
  }
}
let totalBytes = 0;
for (const fname of actualFiles) {
  if (!expectedFiles.includes(fname)) continue;
  const full = join(root, fname);
  const st = lstatSync(full);
  if (!st.isFile() || st.nlink !== 1) {
    errors.push(`src/${fname}: must be a direct regular file without symlinks or hardlinks`);
    continue;
  }
  const buf = readFileSync(full);
  if (buf.includes(0)) errors.push(`src/${fname}: contains NUL byte`);
  totalBytes += buf.length;
}
if (totalBytes > sizeLimit) {
  errors.push(`src: total source size (${totalBytes} bytes) exceeds ${sizeLimit} byte limit`);
}

// 2. Syntax-level AST policy checks.
for (const path of names) {
  if (!existsSync(path) || !lstatSync(path).isFile()) continue;
  const source = readFileSync(path, "utf8");
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  if (file.referencedFiles.length || file.typeReferenceDirectives.length || file.libReferenceDirectives.length
      || file.hasNoDefaultLib || file.commentDirectives?.length || /@ts-(?:nocheck|ignore|expect-error)/.test(source)) {
    fail(file, null, "triple-slash or @ts-ignore/nocheck/expect-error directive is forbidden");
  }
  function visit(node) {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const bindings = clause?.namedBindings;
      const typeOnly = clause?.isTypeOnly || (bindings && ts.isNamedImports(bindings) &&
        !clause.name && bindings.elements.length && bindings.elements.every(spec => spec.isTypeOnly));
      if (!typeOnly || !ts.isStringLiteral(node.moduleSpecifier) ||
          node.moduleSpecifier.text !== "./types" || node.attributes) {
        fail(file, node, 'only `import type { ... } from "./types"` is allowed');
      }
    }
    if (ts.isModuleDeclaration(node) || ts.isImportEqualsDeclaration(node) ||
        ts.isImportTypeNode(node) || ts.isExportAssignment(node) ||
        (ts.isExportDeclaration(node) && node.moduleSpecifier) ||
        ts.isWithStatement(node) || ts.isAwaitExpression(node) || ts.isYieldExpression(node) ||
        (ts.isFunctionLike(node) && node.asteriskToken) ||
        ts.isDecorator(node) || ts.isMetaProperty(node) || ts.isRegularExpressionLiteral(node) ||
        [ts.SyntaxKind.AsyncKeyword, ts.SyntaxKind.ImportKeyword, ts.SyntaxKind.DeclareKeyword, ts.SyntaxKind.AnyKeyword].includes(node.kind)) {
      fail(file, node, `forbidden syntax (${ts.SyntaxKind[node.kind]})`);
    }
    if (ts.isPropertyAccessExpression(node) && bannedProps.has(node.name.text)) {
      fail(file, node, `forbidden property access .${node.name.text}`);
    }
    if (ts.isElementAccessExpression(node)) {
      const key = folded(node.argumentExpression);
      if (key !== undefined && (bannedProps.has(key) || key === "random")) {
        fail(file, node, `forbidden bracket access [${JSON.stringify(key)}]`);
      }
    }
    if (ts.isComputedPropertyName(node)) {
      const key = folded(node.expression);
      if (bannedProps.has(key) || key === "random" || (ts.isBindingElement(node.parent) && key === undefined)) {
        fail(file, node, "forbidden computed property name");
      }
    }
    if ((ts.isStringLiteralLike(node) || ts.isIdentifier(node)) && bannedProps.has(node.text)) {
      const p = node.parent;
      if ((ts.isBindingElement(p) || ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) ||
           ts.isGetAccessorDeclaration(p) || ts.isSetAccessorDeclaration(p)) &&
          (p.name === node || p.propertyName === node)) {
        fail(file, node, `forbidden property name ${node.text}`);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
}

// 3. Type-aware AST checks + canonical export-signature verification (mirrors host contract.ts).
const options = {
  target: ts.ScriptTarget.ES2022, lib: ["lib.es2022.d.ts"], types: [],
  module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  strict: true, noEmit: true, isolatedModules: true, verbatimModuleSyntax: true,
};
const virtualContract = join(root, "__contract_check__.ts");
const host = ts.createCompilerHost(options);
const origGetSourceFile = host.getSourceFile.bind(host);
const origFileExists = host.fileExists.bind(host);
host.getSourceFile = (fileName, languageVersion, ...rest) => {
  if (resolve(fileName) === virtualContract) {
    return ts.createSourceFile(fileName, CONTRACT_SOURCE, languageVersion, true, ts.ScriptKind.TS);
  }
  return origGetSourceFile(fileName, languageVersion, ...rest);
};
host.fileExists = fileName => resolve(fileName) === virtualContract || origFileExists(fileName);

const existingNames = names.filter(p => existsSync(p) && lstatSync(p).isFile());
const program = ts.createProgram([...existingNames, join(root, "types.ts"), virtualContract], options, host);
const checker = program.getTypeChecker();
const own = new Set([...existingNames, join(root, "types.ts")]);
for (const path of existingNames) {
  const source = program.getSourceFile(path);
  if (!source || !ts.isExternalModule(source)) {
    fail(source, null, "file must be an ES module");
    continue;
  }
  function visit(node) {
    if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) return;
    if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return;
    if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
      const srcType = checker.getTypeAtLocation(node.expression);
      const dstType = checker.getTypeAtLocation(node);
      const srcFlags = srcType.flags;
      const srcSym = srcType.getSymbol()?.getName() ?? "";
      const srcCallable = srcType.getCallSignatures().length > 0 || srcType.getConstructSignatures().length > 0;
      const srcBuiltin = sensitiveBuiltinSyms.has(srcSym);
      const srcOpaque = Boolean(srcFlags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.NonPrimitive)) ||
        (isEmptyObjectType(srcType) && !isEmptyObjLiteral(node.expression));
      if (srcCallable || ((srcBuiltin || srcOpaque || isPrimitiveType(srcType)) && !isPrimitiveType(dstType))) {
        fail(source, node, "unsafe type assertion on builtin/callable/unknown/object/primitive is forbidden");
      }
    }
    if (ts.isElementAccessExpression(node)) {
      const key = folded(node.argumentExpression);
      let cur = node.expression;
      while (cur) {
        const targetType = checker.getTypeAtLocation(cur);
        const flags = targetType.flags;
        const isOpaque = Boolean(flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.NonPrimitive)) ||
          (isEmptyObjectType(targetType) && !isEmptyObjLiteral(cur));
        const isCallable = targetType.getCallSignatures().length > 0 || targetType.getConstructSignatures().length > 0;
        const symName = targetType.getSymbol()?.getName() ?? "";
        const exprIdent = ts.isIdentifier(cur) ? cur.text : "";
        if (isOpaque || isCallable ||
            ["Math", "Object", "JSON", "Error", "TypeError", "RangeError"].includes(exprIdent) ||
            sensitiveBuiltinSyms.has(symName)) {
          fail(source, node, "dynamic bracket access on any/unknown/object/callable/builtin is forbidden");
          break;
        }
        if (key === "stack" && isErrorOrOpaqueType(targetType)) {
          fail(source, node, "reading Error.stack is forbidden");
          break;
        }
        if ((key === "match" || key === "matchAll" || key === "search") && isStringOrOpaqueType(targetType)) {
          fail(source, node, `String.prototype.${key} is forbidden`);
          break;
        }
        if (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) ||
            ts.isTypeAssertionExpression(cur) || ts.isSatisfiesExpression(cur) ||
            ts.isNonNullExpression(cur)) {
          cur = cur.expression;
        } else {
          break;
        }
      }
    }
    if (ts.isPropertyAccessExpression(node)) {
      const prop = node.name.text;
      if (prop === "random") {
        const exprType = checker.getTypeAtLocation(node.expression);
        if (exprType.getSymbol()?.getName() === "Math") {
          fail(source, node, "Math.random is forbidden");
        }
      } else if (prop === "stack") {
        if (isErrorOrOpaqueType(checker.getTypeAtLocation(node.expression))) {
          fail(source, node, "reading Error.stack is forbidden");
        }
      } else if (prop === "match" || prop === "matchAll" || prop === "search") {
        if (isStringOrOpaqueType(checker.getTypeAtLocation(node.expression))) {
          fail(source, node, `String.prototype.${prop} is forbidden`);
        }
      }
    }
    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const prop = node.propertyName
        ? (ts.isIdentifier(node.propertyName) || ts.isStringLiteralLike(node.propertyName) ? node.propertyName.text : folded(node.propertyName))
        : (ts.isIdentifier(node.name) ? node.name.text : undefined);
      if (prop === "random") {
        const objType = checker.getTypeAtLocation(node.parent);
        if (objType.getSymbol()?.getName() === "Math") {
          fail(source, node, "Math.random destructuring is forbidden");
        }
      } else if (prop === "stack") {
        if (isErrorOrOpaqueType(checker.getTypeAtLocation(node.parent))) {
          fail(source, node, "destructuring Error.stack is forbidden");
        }
      } else if (prop === "match" || prop === "matchAll" || prop === "search") {
        if (isStringOrOpaqueType(checker.getTypeAtLocation(node.parent))) {
          fail(source, node, `destructuring String.prototype.${prop} is forbidden`);
        }
      }
    }
    if (ts.isIdentifier(node)) {
      const parent = node.parent;
      const isKey = (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        ((ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent)) && parent.name === node) ||
        (ts.isBindingElement(parent) && parent.propertyName === node) ||
        ts.isBreakStatement(parent) || ts.isContinueStatement(parent) || ts.isLabeledStatement(parent);
      if (!isKey) {
        const symbol = ts.isShorthandPropertyAssignment(parent) && parent.name === node
          ? checker.getShorthandAssignmentValueSymbol(parent) : checker.getSymbolAtLocation(node);
        const local = symbol?.declarations?.some(decl => own.has(decl.getSourceFile().fileName));
        if (!local) {
          if (!allowed.has(node.text)) {
            const tip = node.text === "console" ? " (put debug tests under test/ instead)" : "";
            fail(source, node, `global identifier "${node.text}" is not in the sandbox allowlist${tip}`);
          } else if (node.text === "Math") {
            if (!ts.isPropertyAccessExpression(parent) || parent.expression !== node || !safeMathMembers.has(parent.name.text)) {
              fail(source, node, "Math may only be accessed via allowlisted Math.<member> properties");
            }
          } else if (node.text === "Object") {
            if (!ts.isPropertyAccessExpression(parent) || parent.expression !== node || !safeObjectMembers.has(parent.name.text)) {
              fail(source, node, "Object may only be accessed via allowlisted Object.<method> calls");
            }
          } else if (node.text === "JSON") {
            if (!ts.isPropertyAccessExpression(parent) || parent.expression !== node || !safeJsonMembers.has(parent.name.text)) {
              fail(source, node, "JSON may only be accessed via JSON.parse / JSON.stringify");
            }
          } else if (node.text === "Error" || node.text === "TypeError" || node.text === "RangeError") {
            const okErrUse = (ts.isNewExpression(parent) && parent.expression === node) ||
              (ts.isCallExpression(parent) && parent.expression === node) ||
              (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword && parent.right === node);
            if (!okErrUse) {
              fail(source, node, `${node.text} may only be constructed, called, or used with instanceof`);
            }
          } else if (node.text === "String" || node.text === "Number" || node.text === "Boolean") {
            if (ts.isNewExpression(parent) && parent.expression === node) {
              fail(source, node, `boxed primitive wrapper new ${node.text}() is forbidden`);
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}

for (const diag of ts.getPreEmitDiagnostics(program)) {
  const msg = ts.flattenDiagnosticMessageText(diag.messageText, " ");
  if (diag.file && resolve(diag.file.fileName) === virtualContract) {
    errors.push(`contract: ${msg}`);
  } else if (diag.file && diag.start !== undefined) {
    const pos = diag.file.getLineAndCharacterOfPosition(diag.start);
    errors.push(`${diag.file.fileName.replace(root + "/", "src/")}:${pos.line + 1}:${pos.character + 1} ${msg}`);
  } else {
    errors.push(`typecheck: ${msg}`);
  }
}

if (errors.length) {
  for (const e of errors) console.error("POLICY_ERROR:", e);
  process.exit(1);
}
