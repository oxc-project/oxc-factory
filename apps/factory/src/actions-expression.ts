/**
 * Evaluates a GitHub Actions expression, the subset `.github/workflows/relay.yml`'s `if` uses, so
 * a unit test can check the relay against the factory's routes (`relay.test.ts`). Pure.
 *
 * Supported, with GitHub's semantics (https://docs.github.com/actions/reference/evaluate-expressions-in-workflows-and-actions):
 * string, number, boolean and null literals; context paths with `.name`, `['name']` and the `.*`
 * filter; `!`, `==`, `!=`, `&&`, `||` and parentheses; and `contains()`, `startsWith()`,
 * `endsWith()` and `join()`. String comparison is case-insensitive, `&&` and `||` return an
 * operand, and a missing property is null. Anything else throws, so the test cannot pass on a
 * construct it does not understand.
 */

type Value = unknown;

type Token =
  | { kind: "string"; value: string }
  | { kind: "number"; value: number }
  | { kind: "ident"; value: string }
  | { kind: "op"; value: string };

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < source.length) {
    const c = source[i]!;
    if (/\s/.test(c)) {
      i++;
    } else if (c === "'") {
      let value = "";
      i++;
      for (;;) {
        if (i >= source.length) throw new Error("unterminated string");
        if (source[i] === "'") {
          if (source[i + 1] === "'") {
            value += "'";
            i += 2;
            continue;
          }
          i++;
          break;
        }
        value += source[i++];
      }
      tokens.push({ kind: "string", value });
    } else if (/[0-9]/.test(c)) {
      const match = /^[0-9]+(\.[0-9]+)?/.exec(source.slice(i))!;
      tokens.push({ kind: "number", value: Number(match[0]) });
      i += match[0].length;
    } else if (/[A-Za-z_]/.test(c)) {
      const match = /^[A-Za-z_][A-Za-z0-9_-]*/.exec(source.slice(i))!;
      tokens.push({ kind: "ident", value: match[0] });
      i += match[0].length;
    } else {
      const two = source.slice(i, i + 2);
      if (["<=", ">="].includes(two) || "<>".includes(c)) {
        throw new Error(`unsupported operator ${two === "<=" || two === ">=" ? two : c}`);
      }
      if (["==", "!=", "&&", "||"].includes(two)) {
        tokens.push({ kind: "op", value: two });
        i += 2;
      } else if ("!().,[]*".includes(c)) {
        tokens.push({ kind: "op", value: c });
        i++;
      } else {
        throw new Error(`unexpected character ${c}`);
      }
    }
  }
  return tokens;
}

function isTruthy(value: Value): boolean {
  return !(value === false || value === 0 || value === "" || value === null || value === undefined);
}

function toNumber(value: Value): number {
  if (value === null || value === undefined) return 0;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number") return value;
  if (typeof value === "string") return value.trim() === "" ? 0 : Number(value);
  return Number.NaN;
}

function equals(a: Value, b: Value): boolean {
  const left = a === undefined ? null : a;
  const right = b === undefined ? null : b;
  if (typeof left === "string" && typeof right === "string") {
    return left.toLowerCase() === right.toLowerCase();
  }
  if (typeof left === typeof right && (left === null || typeof left !== "object")) {
    return left === right;
  }
  if (typeof left === "object" && left !== null) return left === right;
  if (typeof right === "object" && right !== null) return false;
  return toNumber(left) === toNumber(right);
}

function toText(value: Value): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

const FUNCTIONS: Record<string, (args: Value[]) => Value> = {
  contains: ([haystack, needle]) =>
    Array.isArray(haystack)
      ? haystack.some((item) => equals(item, needle))
      : toText(haystack).toLowerCase().includes(toText(needle).toLowerCase()),
  startswith: ([text, prefix]) =>
    toText(text).toLowerCase().startsWith(toText(prefix).toLowerCase()),
  endswith: ([text, suffix]) => toText(text).toLowerCase().endsWith(toText(suffix).toLowerCase()),
  join: ([items, separator]) =>
    Array.isArray(items)
      ? items.map(toText).join(separator === undefined ? "," : toText(separator))
      : toText(items),
};

function property(value: Value, name: string): Value {
  if (Array.isArray(value) && name === "*") return value;
  if (typeof value !== "object" || value === null) return null;
  // Case-insensitive, as GitHub reads context properties.
  const key = Object.keys(value).find((k) => k.toLowerCase() === name.toLowerCase());
  return key === undefined ? null : (value as Record<string, Value>)[key];
}

/** Evaluates `source` against `context` (`{ github: { event_name, event, repository, ... } }`). */
export function evaluate(source: string, context: Record<string, Value>): Value {
  const tokens = tokenize(source);
  let at = 0;
  const peek = () => tokens[at];
  const isOp = (value: string) => {
    const token = peek();
    return token?.kind === "op" && token.value === value;
  };
  const expect = (value: string) => {
    if (!isOp(value)) throw new Error(`expected ${value} at token ${at}`);
    at++;
  };

  function primary(): Value {
    const token = tokens[at++];
    if (!token) throw new Error("unexpected end");
    if (token.kind === "string" || token.kind === "number") return token.value;
    if (token.kind === "op" && token.value === "(") {
      const value = or();
      expect(")");
      return value;
    }
    if (token.kind !== "ident") throw new Error(`unexpected ${token.value}`);
    const name = token.value;
    if (name === "true") return true;
    if (name === "false") return false;
    if (name === "null") return null;
    if (isOp("(")) {
      at++;
      const fn = FUNCTIONS[name.toLowerCase()];
      if (!fn) throw new Error(`unsupported function ${name}`);
      const args: Value[] = [];
      if (!isOp(")")) {
        args.push(or());
        while (isOp(",")) {
          at++;
          args.push(or());
        }
      }
      expect(")");
      return fn(args);
    }
    let value: Value = property(context, name);
    // Once `.*` has made a list, each later step maps over it.
    let filtered = false;
    for (;;) {
      if (isOp(".")) {
        at++;
        const next = tokens[at++];
        let key: string;
        if (next?.kind === "ident") key = next.value;
        else if (next?.kind === "op" && next.value === "*") key = "*";
        else throw new Error("expected a property name");
        if (key === "*") {
          value = Array.isArray(value)
            ? value
            : typeof value === "object" && value !== null
              ? Object.values(value)
              : [];
          filtered = true;
        } else if (filtered && Array.isArray(value)) {
          value = value.map((item) => property(item, key));
        } else {
          value = property(value, key);
        }
      } else if (isOp("[")) {
        at++;
        const key = or();
        expect("]");
        value = property(value, toText(key));
      } else {
        return value;
      }
    }
  }

  function unary(): Value {
    if (isOp("!")) {
      at++;
      return !isTruthy(unary());
    }
    return primary();
  }

  function comparison(): Value {
    let left = unary();
    while (isOp("==") || isOp("!=")) {
      const op = tokens[at++]!.value;
      const right = unary();
      left = op === "==" ? equals(left, right) : !equals(left, right);
    }
    return left;
  }

  function and(): Value {
    let left = comparison();
    while (isOp("&&")) {
      at++;
      const right = comparison();
      left = isTruthy(left) ? right : left;
    }
    return left;
  }

  function or(): Value {
    let left = and();
    while (isOp("||")) {
      at++;
      const right = and();
      left = isTruthy(left) ? left : right;
    }
    return left;
  }

  const value = or();
  if (at !== tokens.length) throw new Error(`unexpected ${tokens[at]!.value} at token ${at}`);
  return value;
}

/** Whether a job `if` passes: its expression, evaluated, is truthy. */
export function passes(source: string, context: Record<string, Value>): boolean {
  return isTruthy(evaluate(source, context));
}
