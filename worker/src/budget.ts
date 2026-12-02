// isolate の中で同時に流す計算のメモリの枠。計算はそれぞれのリクエストの中で流し、待つ Promise も
// 待つリクエストが自分で作る (別のリクエストの Promise の続きで I/O をしない)

/** 枠を取って計算を流し、終わったら返す。枠が空くまで順に待つ */
export type Budget = <T>(mb: number, run: () => Promise<T>) => Promise<T>;

export const memoryBudget = (limitMb: number): Budget => {
  let used = 0;
  const waiting: { mb: number; wake: () => void }[] = [];
  const fits = (mb: number) => used === 0 || used + mb <= limitMb;
  const release = (mb: number) => {
    used -= mb;
    // 先に待っているものから、入るだけ起こす。先頭が入らなければ後ろも起こさない (大きい計算が待ち続けない)
    while (waiting.length > 0 && fits(waiting[0].mb)) {
      const next = waiting.shift()!;
      used += next.mb;
      next.wake();
    }
  };
  return async (mb, run) => {
    if (waiting.length === 0 && fits(mb)) used += mb;
    else await new Promise<void>((wake) => waiting.push({ mb, wake }));
    try {
      return await run();
    } finally {
      release(mb);
    }
  };
};
