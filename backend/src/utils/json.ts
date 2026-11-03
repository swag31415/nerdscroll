export function parseJsonValue<T>(value: unknown, fallback: T): T {
  if (value == null) {
    return fallback;
  }

  if (Array.isArray(fallback)) {
    if (Array.isArray(value)) {
      return value as T;
    }
    if (typeof value === 'object') {
      return Object.values(value as Record<string, unknown>) as T;
    }
  }

  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as T;
    } catch {
      return fallback;
    }
  }

  return value as T;
}
