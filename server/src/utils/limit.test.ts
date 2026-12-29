import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createLimiter } from "./limit";

test("never runs more tasks at once than allowed", async () => {
  const limit = createLimiter(2);
  let running = 0;
  let peak = 0;

  const results = await Promise.all(
    [1, 2, 3, 4, 5].map((value) =>
      limit(async () => {
        peak = Math.max(peak, ++running);
        await delay(5);
        running--;
        return value;
      }),
    ),
  );

  assert.deepEqual(results, [1, 2, 3, 4, 5]);
  assert.equal(peak, 2);
});

test("a failed task frees its slot", async () => {
  const limit = createLimiter(1);
  await assert.rejects(limit(() => Promise.reject(new Error("failed"))));
  assert.equal(await limit(async () => "ok"), "ok");
});
