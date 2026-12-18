// template.js: URI Templates (RFC 6570) as locators.
//
// A bundled copy of two files from the b3nd-save spike, branch
// spike/uri-template-locators: src/template/template.ts and sql.ts, as of
// 2026-12-18. Do not edit here; rebuild from there. No dependencies. It
// runs in a browser and in the node behind /api/v1/ (functions/api/v1/).
//
//   plan("mutable://open/b3nd-demo/<id>/notes/{id}")  -> prefix, upper, regex
//   matcher(plan)(uri)                                -> { id: "…" } or null
//   toSql(plan, "sqlite")                             -> { where, args, exact }
//   expand(template, values)                          -> a URI, as RFC 6570 says

// ../../../Users/m0/ws/.worktrees/evolve-b3nd-save-templates/src/template/template.ts
var TemplateError = class extends Error {
  /** Same code b3nd uses for a locator a node rejects; HTTP answers 400. */
  code = "INVALID_URI";
  constructor(message) {
    super(message);
    this.name = "TemplateError";
  }
};
var VARCHAR = "(?:[A-Za-z0-9_]|%[0-9A-Fa-f]{2})";
var VARNAME = new RegExp(`^${VARCHAR}+(?:\\.${VARCHAR}+)*$`);
function notLiteral(text) {
  for (let i = 0; i < text.length; ) {
    const point = text.codePointAt(i);
    const ch = String.fromCodePoint(point);
    if (point < 128) {
      if (point <= 32 || point === 127 || "\"'<>\\^`{|}".includes(ch)) {
        return ch;
      }
      if (ch === "%" && !/^%[0-9A-Fa-f]{2}/.test(text.slice(i, i + 3))) {
        return ch;
      }
    } else if (!allowedBeyondAscii(point)) return ch;
    i += ch.length;
  }
  return null;
}
function allowedBeyondAscii(point) {
  if (point >= 55296 && point <= 57343) return false;
  if (point >= 57344 && point <= 63743 || point >= 983040 && point <= 1048573 || point >= 1048576 && point <= 1114109) return true;
  if (point >= 160 && point <= 55295) return true;
  if (point >= 63744 && point <= 64975) return true;
  if (point >= 65008 && point <= 65519) return true;
  if (point >= 917504 && point < 921600) return false;
  return point >= 65536 && point <= 983037 && (point & 65535) <= 65533;
}
function parseTemplate(source) {
  const parts = [];
  let at = 0;
  while (at < source.length) {
    const open = source.indexOf("{", at);
    const text = source.slice(at, open < 0 ? source.length : open);
    const bad = notLiteral(text);
    if (bad !== null) {
      throw new TemplateError(
        bad === "}" ? `A "}" with no "{" before it: ${source}` : `Not allowed in the literal text of a template: ${JSON.stringify(bad)}`
      );
    }
    if (text) parts.push({ kind: "literal", text });
    if (open < 0) break;
    const close = source.indexOf("}", open);
    if (close < 0) throw new TemplateError(`A "{" is never closed: ${source}`);
    parts.push(parseExpression(source.slice(open + 1, close)));
    at = close + 1;
  }
  return { source, parts };
}
function parseExpression(body) {
  if (body === "") throw new TemplateError(`An empty expression: {}`);
  let operator = "";
  let list = body;
  if ("+#./;?&".includes(body[0])) {
    operator = body[0];
    list = body.slice(1);
  } else if ("=,!@|".includes(body[0])) {
    throw new TemplateError(
      `The operator "${body[0]}" in {${body}} is reserved by RFC 6570`
    );
  }
  const names = list.split(",").map((spec) => {
    if (/[:*]/.test(spec)) {
      throw new TemplateError(
        `{${body}} uses a Level 4 modifier (":n" or "*"), which this profile leaves out`
      );
    }
    if (!VARNAME.test(spec)) {
      throw new TemplateError(
        `Not a variable name: ${JSON.stringify(spec)} in {${body}}`
      );
    }
    return spec;
  });
  return { kind: "expression", operator, names };
}
var RULES = {
  "": { first: "", separator: ",", named: false, ifEmpty: "", reserved: false },
  "+": { first: "", separator: ",", named: false, ifEmpty: "", reserved: true },
  "#": {
    first: "#",
    separator: ",",
    named: false,
    ifEmpty: "",
    reserved: true
  },
  ".": {
    first: ".",
    separator: ".",
    named: false,
    ifEmpty: "",
    reserved: false
  },
  "/": {
    first: "/",
    separator: "/",
    named: false,
    ifEmpty: "",
    reserved: false
  },
  ";": {
    first: ";",
    separator: ";",
    named: true,
    ifEmpty: "",
    reserved: false
  },
  "?": {
    first: "?",
    separator: "&",
    named: true,
    ifEmpty: "=",
    reserved: false
  },
  "&": {
    first: "&",
    separator: "&",
    named: true,
    ifEmpty: "=",
    reserved: false
  }
};
function valueOf(params, name) {
  const value = Object.hasOwn(params, name) ? params[name] : void 0;
  if (value === void 0 || value === null) return void 0;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  throw new TemplateError(
    `The value of "${name}" is a list or a map; those need RFC 6570 Level 4, which this profile leaves out`
  );
}
function percentEncode(text) {
  try {
    return encodeURIComponent(text);
  } catch {
    throw new TemplateError("A value holds text that cannot be encoded");
  }
}
function encodeUnreserved(value) {
  return percentEncode(value).replace(
    /[!'()*]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase()
  );
}
function encodeReserved(value) {
  let out = "";
  for (let i = 0; i < value.length; ) {
    if (/^%[0-9A-Fa-f]{2}/.test(value.slice(i, i + 3))) {
      out += value.slice(i, i + 3);
      i += 3;
      continue;
    }
    const ch = String.fromCodePoint(value.codePointAt(i));
    out += /^[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=]$/.test(ch) ? ch : percentEncode(ch);
    i += ch.length;
  }
  return out;
}
function expandExpression(expression, params) {
  const rule = RULES[expression.operator];
  let out = "";
  let first = true;
  for (const name of expression.names) {
    const value = valueOf(params, name);
    if (value === void 0) continue;
    out += first ? rule.first : rule.separator;
    first = false;
    const encoded = rule.reserved ? encodeReserved(value) : encodeUnreserved(value);
    if (!rule.named) out += encoded;
    else out += name + (value === "" ? rule.ifEmpty : "=" + encoded);
  }
  return out;
}
function expand(template, params) {
  const parsed = typeof template === "string" ? parseTemplate(template) : template;
  return parsed.parts.map(
    (part) => part.kind === "literal" ? encodeReserved(part.text) : expandExpression(part, params)
  ).join("");
}
var escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function upperBound(prefix) {
  const points = Array.from(prefix);
  while (points.length > 0) {
    const last = points.pop().codePointAt(0);
    if (last < 1114111) {
      const next = last === 55295 ? 57344 : last + 1;
      return points.join("") + String.fromCodePoint(next);
    }
  }
  return null;
}
function plan(template, params = {}) {
  const parsed = typeof template === "string" ? parseTemplate(template) : template;
  const bound = [];
  const push = (text) => {
    if (text === "") return;
    const last = bound[bound.length - 1];
    if (last?.kind === "literal") last.text += text;
    else bound.push({ kind: "literal", text });
  };
  for (const part of parsed.parts) {
    if (part.kind === "literal") {
      push(encodeReserved(part.text));
      continue;
    }
    const canBeHole = (part.operator === "" || part.operator === "+") && part.names.length === 1;
    if (canBeHole && valueOf(params, part.names[0]) === void 0) {
      const name = part.names[0];
      if (bound.some((b) => b.kind === "literal" && b.text.includes("?"))) {
        throw new TemplateError(
          `{${name}} is in the query string and has no value. Only the path can be ranged over`
        );
      }
      const other = part.operator === "+" && bound.find((b) => b.kind === "hole" && b.many);
      if (other) {
        throw new TemplateError(
          `{+${other.name}} and {+${name}} are both left out, so what each held cannot be told apart. Only one variable can span path segments`
        );
      }
      const previous = bound[bound.length - 1];
      const before = bound[bound.length - 2];
      const neighbour = previous?.kind === "hole" ? previous : previous?.kind === "literal" && !previous.text.includes("/") && before?.kind === "hole" ? before : void 0;
      if (neighbour) {
        throw new TemplateError(
          `{${neighbour.name}} and {${name}} share a path segment, so what each held cannot be told apart. Give one of them a value`
        );
      }
      if (bound.some((b) => b.kind === "hole" && b.name === name)) {
        throw new TemplateError(
          `{${name}} is left out twice, and no single value can fill both places`
        );
      }
      bound.push({
        kind: "hole",
        name: part.names[0],
        many: part.operator === "+"
      });
    } else push(expandExpression(part, params));
  }
  let query = "";
  const path = [];
  for (let i = 0; i < bound.length; i++) {
    const part = bound[i];
    const mark = part.kind === "literal" ? part.text.indexOf("?") : -1;
    if (mark < 0) {
      path.push(part);
      continue;
    }
    const rest = [
      { kind: "literal", text: part.text.slice(mark) },
      ...bound.slice(i + 1)
    ];
    const hole = rest.find((p) => p.kind === "hole");
    if (hole) {
      throw new TemplateError(
        `{${hole.name}} is in the query string and has no value. Only the path can be ranged over`
      );
    }
    query = rest.map((p) => p.text).join("");
    const before = part.text.slice(0, mark);
    if (before) path.push({ kind: "literal", text: before });
    break;
  }
  const head = path[0];
  const prefix = head?.kind === "literal" ? head.text : "";
  const tail = head?.kind === "literal" ? path.slice(1) : path;
  const regex = "^" + escapeRegex(prefix) + tail.map(
    (part) => part.kind === "literal" ? escapeRegex(part.text) : part.many ? "(.+)" : "([^/]+)"
  ).join("") + "$";
  return {
    template: parsed.source,
    prefix,
    upper: upperBound(prefix),
    tail,
    names: tail.filter((p) => p.kind === "hole").map((p) => p.name),
    regex,
    query
  };
}
function matcher(p) {
  const regex = new RegExp(p.regex, "s");
  const holes = p.tail.filter((part) => part.kind === "hole");
  return (uri) => {
    const found = regex.exec(uri);
    if (!found) return null;
    const values = {};
    holes.forEach((hole, i) => {
      const raw = found[i + 1];
      if (hole.many) values[hole.name] = raw;
      else {
        try {
          values[hole.name] = decodeURIComponent(raw);
        } catch {
          values[hole.name] = raw;
        }
      }
    });
    return values;
  };
}

// ../../../Users/m0/ws/.worktrees/evolve-b3nd-save-templates/src/template/sql.ts
function toSql(plan2, dialect, options = {}) {
  const uri = options.column ?? "uri";
  const args = [];
  const postgres = dialect === "postgres";
  const bind = (value) => {
    args.push(value);
    return postgres ? "$" + args.length : "?";
  };
  const col = postgres ? uri + ' COLLATE "C"' : uri;
  if (plan2.tail.length === 0) {
    return { where: `${col} = ${bind(plan2.prefix)}`, args, exact: true };
  }
  const clauses = [];
  const onlyRest = plan2.tail.length === 1 && plan2.tail[0].kind === "hole" && plan2.tail[0].many;
  if (plan2.prefix !== "") {
    clauses.push(`${col} ${onlyRest ? ">" : ">="} ${bind(plan2.prefix)}`);
    if (plan2.upper !== null) clauses.push(`${col} < ${bind(plan2.upper)}`);
  } else if (onlyRest) clauses.push(`${col} <> ${bind("")}`);
  if (onlyRest) return { where: clauses.join(" AND "), args, exact: true };
  if (dialect === "postgres") {
    clauses.push(`${uri} ~ ${bind(plan2.regex)}`);
    return { where: clauses.join(" AND "), args, exact: true };
  }
  if (dialect === "mysql") {
    const regex = plan2.regex.replace(/\$$/, "\\z");
    clauses.push(`REGEXP_LIKE(${uri}, ${bind(regex)}, 'cn')`);
    return { where: clauses.join(" AND "), args, exact: true };
  }
  const pattern = plan2.tail.map(globPart).join("");
  const fits = options.maxPatternBytes === void 0 || new TextEncoder().encode(pattern).length <= options.maxPatternBytes;
  const rest = () => `substr(${uri}, length(${bind(plan2.prefix)}) + 1)`;
  if (fits) clauses.push(`${rest()} GLOB ${bind(pattern)}`);
  const anyDepth = plan2.tail.some((t) => t.kind === "hole" && t.many);
  if (!anyDepth) {
    const slashes = plan2.tail.reduce(
      (n, t) => n + (t.kind === "literal" ? t.text.split("/").length - 1 : 0),
      0
    );
    clauses.push(
      `length(${rest()}) - length(replace(${rest()}, '/', '')) = ${slashes}`
    );
  }
  return {
    // With no prefix and no pattern there is nothing to say in SQL.
    where: clauses.length > 0 ? clauses.join(" AND ") : "1 = 1",
    args,
    exact: fits && !anyDepth
  };
}
function globPart(part) {
  if (part.kind === "hole") return "?*";
  return part.text.replace(/[*?[]/g, (c) => "[" + c + "]");
}
export {
  TemplateError,
  expand,
  matcher,
  parseTemplate,
  plan,
  toSql,
  upperBound
};
