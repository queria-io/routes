/** Binary min-heap of (key, value) */
export class MinHeap {
  private readonly keys: number[] = [];
  private readonly values: number[] = [];

  get size(): number {
    return this.keys.length;
  }

  push(key: number, value: number): void {
    const { keys, values } = this;
    let i = keys.push(key) - 1;
    values.push(value);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (keys[parent] <= key) break;
      keys[i] = keys[parent];
      values[i] = values[parent];
      i = parent;
    }
    keys[i] = key;
    values[i] = value;
  }

  pop(): [number, number] | undefined {
    const { keys, values } = this;
    const key = keys.pop();
    const value = values.pop();
    if (key === undefined || value === undefined) return undefined;
    if (keys.length === 0) return [key, value];
    const top: [number, number] = [keys[0], values[0]];
    let i = 0;
    for (;;) {
      const l = 2 * i + 1;
      const child = l + 1 < keys.length && keys[l + 1] < keys[l] ? l + 1 : l;
      if (child >= keys.length || keys[child] >= key) break;
      keys[i] = keys[child];
      values[i] = values[child];
      i = child;
    }
    keys[i] = key;
    values[i] = value;
    return top;
  }
}
