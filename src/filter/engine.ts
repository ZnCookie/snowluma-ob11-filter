import { getByPath } from './path.js';

export class FilterCompileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FilterCompileError';
  }
}

export type Predicate = (value: unknown, exists: boolean) => boolean;

export interface CompiledFilter {
  match(event: unknown): boolean;
}

const LEADING_GO_FLAGS_RE = /^\(\?([ims]+)\)/;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;

  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }

  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    for (const k of keysA) {
      if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
      if (!deepEqual(a[k], b[k])) return false;
    }
    return true;
  }

  return false;
}

/**
 * Compile a regex string, translating leading Go RE2 inline flags like `(?i)` / `(?ms)`
 * into JS RegExp flags so existing go-cqhttp regex rules work out of the box.
 */
function compileRegex(pattern: string, path: string): RegExp {
  let source = pattern;
  let flags = '';
  const match = LEADING_GO_FLAGS_RE.exec(source);
  if (match) {
    const uniqueFlags = new Set(match[1].split(''));
    flags = Array.from(uniqueFlags).join('');
    source = source.slice(match[0].length);
  }
  try {
    return new RegExp(source, flags);
  } catch (err) {
    throw new FilterCompileError(
      `Invalid regex at ${path}: ${pattern} (${err instanceof Error ? err.message : String(err)})`
    );
  }
}

function compileRuleObject(rule: Record<string, unknown>, trace: string): Predicate {
  const keys = Object.keys(rule);
  if (keys.length === 0) {
    return () => true;
  }

  const predicates: Predicate[] = [];

  for (const key of keys) {
    const expected = rule[key];
    const nextTrace = trace ? `${trace}.${key}` : key;

    if (key.startsWith('.')) {
      predicates.push(compileOperator(key, expected, nextTrace));
    } else if (isPlainObject(expected)) {
      const childPredicate = compileRuleObject(expected, nextTrace);
      predicates.push((value, exists) => {
        if (!exists) {
          return childPredicate(undefined, false);
        }
        const resolved = getByPath(value, key);
        return childPredicate(resolved.value, resolved.exists);
      });
    } else {
      // Implicit .eq on field lookup
      predicates.push((value, exists) => {
        if (!exists) return false;
        const resolved = getByPath(value, key);
        return resolved.exists && deepEqual(resolved.value, expected);
      });
    }
  }

  if (predicates.length === 1) {
    return predicates[0];
  }

  return (value, exists) => {
    for (const pred of predicates) {
      if (!pred(value, exists)) return false;
    }
    return true;
  };
}

function compileOperator(op: string, arg: unknown, trace: string): Predicate {
  switch (op) {
    case '.eq':
      return (value, exists) => exists && deepEqual(value, arg);

    case '.neq':
      return (value, exists) => !exists || !deepEqual(value, arg);

    case '.not': {
      if (!isPlainObject(arg)) {
        throw new FilterCompileError(`Operator ".not" at ${trace} requires an object argument`);
      }
      const inner = compileRuleObject(arg, trace);
      return (value, exists) => !inner(value, exists);
    }

    case '.and': {
      if (isPlainObject(arg)) {
        return compileRuleObject(arg, trace);
      }
      if (Array.isArray(arg)) {
        const children = arg.map((item, idx) => {
          if (!isPlainObject(item)) {
            throw new FilterCompileError(
              `Operator ".and" array item at ${trace}[${idx}] must be an object`
            );
          }
          return compileRuleObject(item, `${trace}[${idx}]`);
        });
        return (value, exists) => children.every((fn) => fn(value, exists));
      }
      throw new FilterCompileError(
        `Operator ".and" at ${trace} requires an object (or array of objects) argument`
      );
    }

    case '.or': {
      if (!Array.isArray(arg)) {
        throw new FilterCompileError(`Operator ".or" at ${trace} requires an array of objects`);
      }
      const children = arg.map((item, idx) => {
        if (!isPlainObject(item)) {
          throw new FilterCompileError(
            `Operator ".or" item at ${trace}[${idx}] must be an object`
          );
        }
        return compileRuleObject(item, `${trace}[${idx}]`);
      });
      if (children.length === 0) {
        return () => false;
      }
      return (value, exists) => children.some((fn) => fn(value, exists));
    }

    case '.in': {
      if (Array.isArray(arg)) {
        return (value, exists) => exists && arg.some((item) => deepEqual(value, item));
      }
      if (typeof arg === 'string') {
        return (value, exists) => exists && typeof value === 'string' && arg.includes(value);
      }
      throw new FilterCompileError(`Operator ".in" at ${trace} requires an array or string`);
    }

    case '.contains': {
      if (typeof arg !== 'string') {
        throw new FilterCompileError(`Operator ".contains" at ${trace} requires a string`);
      }
      return (value, exists) => exists && typeof value === 'string' && value.includes(arg);
    }

    case '.regex': {
      if (typeof arg !== 'string') {
        throw new FilterCompileError(`Operator ".regex" at ${trace} requires a string`);
      }
      const regex = compileRegex(arg, trace);
      return (value, exists) => exists && typeof value === 'string' && regex.test(value);
    }

    default:
      throw new FilterCompileError(`Unknown filter operator "${op}" at ${trace}`);
  }
}

/**
 * Compile a go-cqhttp compatible filter.json object into an executable matcher.
 */
export function compileFilter(rawRule: unknown): CompiledFilter {
  if (!isPlainObject(rawRule)) {
    throw new FilterCompileError('Filter root must be a JSON object');
  }
  const predicate = compileRuleObject(rawRule, '$');
  return {
    match(event: unknown): boolean {
      return predicate(event, event !== undefined);
    },
  };
}
