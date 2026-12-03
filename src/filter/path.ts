export interface PathLookupResult {
  exists: boolean;
  value: unknown;
}

const ARRAY_INDEX_RE = /^(0|[1-9]\d*)$/;

/**
 * Resolve a GJSON-style dot-separated path against a JSON value.
 * Supports:
 * - Direct keys (including literal keys containing dots)
 * - Nested object keys: "sender.user_id"
 * - Array indices: "message.0.data.text"
 * - Array length shorthand: "message.#"
 */
export function getByPath(root: unknown, path: string): PathLookupResult {
  if (root === null || root === undefined || typeof root !== 'object') {
    return { exists: false, value: undefined };
  }

  // Exact key match takes precedence for non-array objects
  if (!Array.isArray(root) && Object.prototype.hasOwnProperty.call(root, path)) {
    return {
      exists: true,
      value: (root as Record<string, unknown>)[path],
    };
  }

  const segments = splitPath(path);
  let current: unknown = root;

  for (const segment of segments) {
    if (current === null || current === undefined || typeof current !== 'object') {
      return { exists: false, value: undefined };
    }

    if (Array.isArray(current)) {
      if (segment === '#') {
        current = current.length;
        continue;
      }
      if (!ARRAY_INDEX_RE.test(segment)) {
        return { exists: false, value: undefined };
      }
      const idx = Number(segment);
      if (idx >= current.length) {
        return { exists: false, value: undefined };
      }
      current = current[idx];
    } else {
      const record = current as Record<string, unknown>;
      if (!Object.prototype.hasOwnProperty.call(record, segment)) {
        return { exists: false, value: undefined };
      }
      current = record[segment];
    }
  }

  return { exists: true, value: current };
}

function splitPath(path: string): string[] {
  const parts: string[] = [];
  let buf = '';
  for (let i = 0; i < path.length; i++) {
    const ch = path[i];
    if (ch === '\\' && i + 1 < path.length && path[i + 1] === '.') {
      buf += '.';
      i++;
    } else if (ch === '.') {
      parts.push(buf);
      buf = '';
    } else {
      buf += ch;
    }
  }
  parts.push(buf);
  return parts;
}
