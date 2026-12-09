// Safe expression evaluator for workflow parameters.
// Grammar: literals, $json/$vars/$node/$loop paths, arithmetic,
// comparison, logical, ternary, parentheses, template {{ }} strings.
// No eval/Function, no calls, no assignments. Property access is
// own-property only and __proto__/constructor/prototype are rejected.

export const MAX_EXPRESSION_LENGTH = 500;
export const MAX_EXPRESSION_DEPTH = 50;
const MAX_AST_NODES = 200;
const BLOCKED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ROOTS = new Set(["json", "vars", "node", "loop"]);

export class ExpressionError extends Error {
  constructor(message) { super(message); this.name = "ExpressionError"; }
}

function tokenize(src) {
  const tokens = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === " " || ch === "\t" || ch === "\n") { i++; continue; }
    if (src.startsWith("&&", i)) { tokens.push({ t: "op", v: "&&" }); i += 2; continue; }
    if (src.startsWith("||", i)) { tokens.push({ t: "op", v: "||" }); i += 2; continue; }
    if (src.startsWith("==", i)) { tokens.push({ t: "op", v: "==" }); i += 2; continue; }
    if (src.startsWith("!=", i)) { tokens.push({ t: "op", v: "!=" }); i += 2; continue; }
    if (src.startsWith(">=", i)) { tokens.push({ t: "op", v: ">=" }); i += 2; continue; }
    if (src.startsWith("<=", i)) { tokens.push({ t: "op", v: "<=" }); i += 2; continue; }
    if (src.startsWith("??", i)) { tokens.push({ t: "op", v: "??" }); i += 2; continue; }
    if ("+-*/%()<>!?:.,[]".includes(ch)) { tokens.push({ t: "op", v: ch }); i++; continue; }
    if (ch === "=") throw new ExpressionError("assignment is not allowed in expressions");
    if (ch === "'" || ch === '"') {
      const quote = ch; i++;
      let out = "";
      let closed = false;
      while (i < src.length) {
        const c = src[i++];
        if (c === "\\") {
          const n = src[i++];
          if (n === "n") out += "\n";
          else if (n === "t") out += "\t";
          else if (n === quote || n === "\\") out += n;
          else throw new ExpressionError("unsupported escape in string literal");
        } else if (c === quote) { closed = true; break; }
        else out += c;
      }
      if (!closed) throw new ExpressionError("unterminated string literal");
      tokens.push({ t: "string", v: out });
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i;
      while (j < src.length && /[0-9.]/.test(src[j])) j++;
      const num = Number(src.slice(i, j));
      if (!Number.isFinite(num)) throw new ExpressionError("invalid number literal");
      tokens.push({ t: "number", v: num });
      i = j;
      continue;
    }
    if (ch === "$") {
      let j = i + 1;
      while (j < src.length && /[A-Za-z0-9_]/.test(src[j])) j++;
      const root = src.slice(i + 1, j);
      if (!ROOTS.has(root)) throw new ExpressionError("unknown expression root: $" + root);
      tokens.push({ t: "root", v: root });
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < src.length && /[A-Za-z0-9_]/.test(src[j])) j++;
      tokens.push({ t: "ident", v: src.slice(i, j) });
      i = j;
      continue;
    }
    throw new ExpressionError("unexpected character: " + ch);
  }
  tokens.push({ t: "eof", v: "" });
  return tokens;
}

const PRECEDENCE = { "??": 1, "||": 2, "&&": 3, "==": 4, "!=": 4, "<": 5, "<=": 5, ">": 5, ">=": 5, "+": 6, "-": 6, "*": 7, "/": 7, "%": 7 };

class Parser {
  constructor(tokens) { this.tokens = tokens; this.pos = 0; this.nodes = 0; }
  peek() { return this.tokens[this.pos]; }
  next() { return this.tokens[this.pos++]; }
  expectOp(v) {
    const t = this.next();
    if (t.t !== "op" || t.v !== v) throw new ExpressionError("expected '" + v + "'");
  }
  count() { if (++this.nodes > MAX_AST_NODES) throw new ExpressionError("expression too large"); }
  parseTop() {
    const e = this.parseConditional(0);
    if (this.peek().t !== "eof") throw new ExpressionError("unexpected trailing token: " + this.peek().v);
    return e;
  }
  parseConditional(depth) {
    if (depth > MAX_EXPRESSION_DEPTH) throw new ExpressionError("expression nesting too deep");
    let e = this.parseBinary(1, depth);
    if (this.peek().t === "op" && this.peek().v === "?") {
      this.next();
      this.count();
      const thenE = this.parseConditional(depth + 1);
      this.expectOp(":");
      const elseE = this.parseConditional(depth + 1);
      e = { kind: "cond", test: e, then: thenE, else: elseE };
    }
    return e;
  }
  parseBinary(minPrec, depth) {
    let left = this.parseUnary(depth);
    for (;;) {
      const t = this.peek();
      if (t.t !== "op") break;
      const prec = PRECEDENCE[t.v];
      if (!prec || prec < minPrec) break;
      this.next();
      this.count();
      const right = this.parseBinary(prec + 1, depth + 1);
      left = { kind: "binary", op: t.v, left, right };
    }
    return left;
  }
  parseUnary(depth) {
    const t = this.peek();
    if (t.t === "op" && (t.v === "!" || t.v === "-")) {
      this.next();
      this.count();
      return { kind: "unary", op: t.v, arg: this.parseUnary(depth + 1) };
    }
    return this.parsePrimary(depth);
  }
  parsePrimary(depth) {
    this.count();
    const t = this.next();
    if (t.t === "number" || t.t === "string") return { kind: "lit", v: t.v };
    if (t.t === "ident") {
      if (t.v === "true") return { kind: "lit", v: true };
      if (t.v === "false") return { kind: "lit", v: false };
      if (t.v === "null") return { kind: "lit", v: null };
      throw new ExpressionError("bare identifiers are not allowed (use $json/$vars paths): " + t.v);
    }
    if (t.t === "op" && t.v === "(") {
      const e = this.parseConditional(depth + 1);
      this.expectOp(")");
      return e;
    }
    if (t.t === "root") {
      const segments = [];
      for (;;) {
        const p = this.peek();
        if (p.t === "op" && p.v === ".") {
          this.next();
          const name = this.next();
          if (name.t !== "ident") throw new ExpressionError("expected property name after '.'");
          if (BLOCKED_KEYS.has(name.v)) throw new ExpressionError("blocked property: " + name.v);
          segments.push(name.v);
          continue;
        }
        if (p.t === "op" && p.v === "[") {
          this.next();
          const idx = this.parseConditional(depth + 1);
          this.expectOp("]");
          segments.push({ indexExpr: idx });
          continue;
        }
        break;
      }
      return { kind: "path", root: t.v, segments };
    }
    throw new ExpressionError("unexpected token: " + (t.v || t.t));
  }
}

export function parseExpression(src) {
  const s = String(src == null ? "" : src);
  if (s.length > MAX_EXPRESSION_LENGTH) throw new ExpressionError("expression exceeds " + MAX_EXPRESSION_LENGTH + " chars");
  if (!s.trim()) throw new ExpressionError("empty expression");
  return new Parser(tokenize(s)).parseTop();
}

function isTruthy(v) {
  return v === true || (typeof v === "number" && v !== 0) || (typeof v === "string" && v.length > 0);
}
function toNum(v) {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) throw new ExpressionError("non-numeric operand in arithmetic");
  return n;
}
function safeGet(obj, key) {
  const k = String(key);
  if (BLOCKED_KEYS.has(k)) throw new ExpressionError("blocked property: " + k);
  if (obj == null) return undefined;
  if (Array.isArray(obj)) {
    const idx = Number(k);
    return Number.isInteger(idx) && idx >= 0 && idx < obj.length ? obj[idx] : undefined;
  }
  if (typeof obj === "object") {
    return Object.prototype.hasOwnProperty.call(obj, k) ? obj[k] : undefined;
  }
  return undefined;
}

function evalNode(node, scope) {
  switch (node.kind) {
    case "lit": return node.v;
    case "path": {
      let cur = scope[node.root];
      for (const seg of node.segments) {
        const key = typeof seg === "string" ? seg : evalNode(seg.indexExpr, scope);
        cur = safeGet(cur, key);
        if (cur === undefined) return undefined;
      }
      return cur;
    }
    case "unary": {
      const v = evalNode(node.arg, scope);
      return node.op === "!" ? !isTruthy(v) : -toNum(v);
    }
    case "cond":
      return isTruthy(evalNode(node.test, scope)) ? evalNode(node.then, scope) : evalNode(node.else, scope);
    case "binary": {
      if (node.op === "&&") return isTruthy(evalNode(node.left, scope)) && isTruthy(evalNode(node.right, scope));
      if (node.op === "||") return isTruthy(evalNode(node.left, scope)) || isTruthy(evalNode(node.right, scope));
      if (node.op === "??") {
        const l = evalNode(node.left, scope);
        return l === null || l === undefined ? evalNode(node.right, scope) : l;
      }
      const l = evalNode(node.left, scope);
      const r = evalNode(node.right, scope);
      switch (node.op) {
        case "==": return l == r; // primitives only by construction
        case "!=": return l != r;
        case "<": return toNum(l) < toNum(r);
        case "<=": return toNum(l) <= toNum(r);
        case ">": return toNum(l) > toNum(r);
        case ">=": return toNum(l) >= toNum(r);
        case "+":
          if (typeof l === "string" || typeof r === "string") return String(l ?? "") + String(r ?? "");
          return toNum(l) + toNum(r);
        case "-": return toNum(l) - toNum(r);
        case "*": return toNum(l) * toNum(r);
        case "/": { const d = toNum(r); if (d === 0) throw new ExpressionError("division by zero"); return toNum(l) / d; }
        case "%": { const d = toNum(r); if (d === 0) throw new ExpressionError("division by zero"); return toNum(l) % d; }
        default: throw new ExpressionError("unsupported operator: " + node.op);
      }
    }
    default: throw new ExpressionError("unknown AST node: " + node.kind);
  }
}

export function evaluateExpression(src, scope = {}) {
  const ast = typeof src === "string" ? parseExpression(src) : src;
  return evalNode(ast, { json: {}, vars: {}, node: {}, loop: null, ...scope });
}

export function evalTemplate(text, scope = {}) {
  return String(text).replace(/\{\{([\s\S]*?)\}\}/g, (_m, inner) => {
    const v = evaluateExpression(inner.trim(), scope);
    return v === null || v === undefined ? "" : String(v);
  });
}

export { isTruthy };
