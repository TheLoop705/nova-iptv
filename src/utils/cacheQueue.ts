const operations = new Map<string, Promise<unknown>>();

/**
 * Two lock keys conflict when they are equal, or when one ends in ':' (a whole namespace, e.g. a
 * playlist's VOD cache being cleared) and the other lies inside it. Different parts of one
 * namespace (movies, series, single categories) run independently.
 */
const conflicts = (a: string, b: string) => a === b || (a.endsWith(':') && b.startsWith(a)) || (b.endsWith(':') && a.startsWith(b));

/** Keep a paged cache reader, writer and clear operation consistent per cache part. */
export function withCacheLock<T>(key: string, work: () => Promise<T>): Promise<T> {
  const waits: Promise<unknown>[] = [];
  for (const [other, operation] of operations) if (conflicts(key, other)) waits.push(operation.catch(() => {}));
  const result = Promise.all(waits).then(work);
  operations.set(key, result);
  void result.finally(() => { if (operations.get(key) === result) operations.delete(key); }).catch(() => {});
  return result;
}
