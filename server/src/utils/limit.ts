/** Returns a runner that lets at most `max` of its tasks run at once. */
export function createLimiter(max: number) {
  let running = 0;
  const waiting: Array<() => void> = [];

  return async function run<T>(task: () => Promise<T>): Promise<T> {
    if (running < max) running++;
    // A finishing task hands its slot straight to the next one in line.
    else await new Promise<void>((resolve) => waiting.push(resolve));

    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
}
