/** Bound simultaneous object reads, preserving the sequence order of results. */
export async function mapReads<T, R>(items: T[], read: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(16, items.length) }, async () => {
    while (i < items.length) {
      const index = i++;
      results[index] = await read(items[index]!, index);
    }
  }));
  return results;
}
