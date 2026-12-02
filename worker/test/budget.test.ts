import { describe, expect, it } from "vitest";
import { memoryBudget } from "../src/budget";

/** 外から終わらせられる計算 */
const job = () => {
  let finish = () => {};
  const done = new Promise<void>((r) => (finish = r));
  return { run: () => done, finish };
};
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("memoryBudget", () => {
  it("runs what fits at once and makes the rest wait in order", async () => {
    const budget = memoryBudget(100);
    const started: string[] = [];
    const [a, b, c] = [job(), job(), job()];
    const run = (name: string, mb: number, j: ReturnType<typeof job>) =>
      budget(mb, () => (started.push(name), j.run()));
    const all = [run("car", 60, a), run("bike", 30, b), run("car2", 60, c)];
    await tick();
    expect(started).toEqual(["car", "bike"]);
    b.finish();
    await tick();
    expect(started).toEqual(["car", "bike"]);
    a.finish();
    await tick();
    expect(started).toEqual(["car", "bike", "car2"]);
    c.finish();
    await Promise.all(all);
  });

  it("runs a job larger than the limit alone, and frees the room when it fails", async () => {
    const budget = memoryBudget(50);
    await expect(budget(80, () => Promise.reject(new Error("x")))).rejects.toThrow("x");
    await expect(budget(80, async () => "ok")).resolves.toBe("ok");
  });
});
