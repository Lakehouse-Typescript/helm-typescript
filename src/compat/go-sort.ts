/*
 * The sort of Go's "sort" package: a pattern-defeating quicksort. It is not stable, so items that
 * compare as equal can change places. Helm uses the first match in a sorted list, which makes the
 * exact order matter for chart versions that only differ in their build metadata.
 */

const maxInsertionLength = 12;
const minNintherLength = 50;
const maxSwaps = 12;

type SortedHint = "unknown" | "increasing" | "decreasing";

/** Sorts in place, and leaves equal items in the same order as Go would. */
export function sortLikeGo<T>(items: T[], isLess: (left: T, right: T) => boolean): void {
  new GoSorter(items, isLess).sort(0, items.length, items.length.toString(2).length);
}

class GoSorter<T> {
  constructor(private readonly items: T[], private readonly isLess: (left: T, right: T) => boolean) {}

  sort(start: number, end: number, badPivotLimit: number): void {
    let from = start;
    let to = end;
    let limit = badPivotLimit;
    let wasBalanced = true;
    let wasPartitioned = true;
    for (;;) {
      const length = to - from;
      if (length <= maxInsertionLength) return this.insertionSort(from, to);
      if (limit === 0) return this.heapSort(from, to);
      if (!wasBalanced) {
        this.breakPatterns(from, to);
        limit -= 1;
      }
      let { pivot, hint } = this.choosePivot(from, to);
      if (hint === "decreasing") {
        for (let left = from, right = to - 1; left < right; left += 1, right -= 1) this.swap(left, right);
        pivot = to - 1 - (pivot - from);
        hint = "increasing";
      }
      if (wasBalanced && wasPartitioned && hint === "increasing" && this.partialInsertionSort(from, to)) return;
      if (from > 0 && !this.less(from - 1, pivot)) {
        from = this.partitionEqual(from, to, pivot);
        continue;
      }
      const middle = this.partition(from, to, pivot);
      wasPartitioned = middle.wasPartitioned;
      const leftLength = middle.pivot - from;
      const rightLength = to - middle.pivot;
      wasBalanced = Math.min(leftLength, rightLength) >= Math.trunc(length / 8);
      if (leftLength < rightLength) {
        this.sort(from, middle.pivot, limit);
        from = middle.pivot + 1;
      } else {
        this.sort(middle.pivot + 1, to, limit);
        to = middle.pivot;
      }
    }
  }

  private less(left: number, right: number): boolean {
    return this.isLess(this.items[left] as T, this.items[right] as T);
  }

  private swap(left: number, right: number): void {
    const item = this.items[left] as T;
    this.items[left] = this.items[right] as T;
    this.items[right] = item;
  }

  private insertionSort(from: number, to: number): void {
    for (let index = from + 1; index < to; index += 1) {
      for (let position = index; position > from && this.less(position, position - 1); position -= 1) this.swap(position, position - 1);
    }
  }

  private heapSort(from: number, to: number): void {
    const length = to - from;
    for (let index = Math.trunc((length - 1) / 2); index >= 0; index -= 1) this.siftDown(from, index, length);
    for (let index = length - 1; index >= 0; index -= 1) {
      this.swap(from, from + index);
      this.siftDown(from, 0, index);
    }
  }

  private siftDown(first: number, start: number, end: number): void {
    let root = start;
    for (;;) {
      let child = 2 * root + 1;
      if (child >= end) return;
      if (child + 1 < end && this.less(first + child, first + child + 1)) child += 1;
      if (!this.less(first + root, first + child)) return;
      this.swap(first + root, first + child);
      root = child;
    }
  }

  private partition(from: number, to: number, pivot: number): { readonly pivot: number; readonly wasPartitioned: boolean } {
    this.swap(from, pivot);
    let left = from + 1;
    let right = to - 1;
    for (let swaps = 0; ; swaps += 1) {
      while (left <= right && this.less(left, from)) left += 1;
      while (left <= right && !this.less(right, from)) right -= 1;
      if (left > right) {
        this.swap(right, from);
        return { pivot: right, wasPartitioned: swaps === 0 };
      }
      this.swap(left, right);
      left += 1;
      right -= 1;
    }
  }

  private partitionEqual(from: number, to: number, pivot: number): number {
    this.swap(from, pivot);
    let left = from + 1;
    let right = to - 1;
    for (;;) {
      while (left <= right && !this.less(from, left)) left += 1;
      while (left <= right && this.less(from, right)) right -= 1;
      if (left > right) return left;
      this.swap(left, right);
      left += 1;
      right -= 1;
    }
  }

  /** Moves a few items that are out of place. Returns whether everything is sorted then. */
  private partialInsertionSort(from: number, to: number): boolean {
    let index = from + 1;
    for (let step = 0; step < 5; step += 1) {
      while (index < to && !this.less(index, index - 1)) index += 1;
      if (index === to) return true;
      if (to - from < 50) return false;
      this.swap(index, index - 1);
      if (index - from >= 2) {
        for (let position = index - 1; position >= 1 && this.less(position, position - 1); position -= 1) this.swap(position, position - 1);
      }
      if (to - index >= 2) {
        for (let position = index + 1; position < to && this.less(position, position - 1); position += 1) this.swap(position, position - 1);
      }
    }
    return false;
  }

  private breakPatterns(from: number, to: number): void {
    const length = to - from;
    if (length < 8) return;
    let random = BigInt(length);
    const mask = (1n << BigInt(length.toString(2).length)) - 1n;
    const middle = from + Math.trunc(length / 4) * 2;
    for (let index = middle - 1; index <= middle + 1; index += 1) {
      random = BigInt.asUintN(64, random ^ (random << 13n));
      random ^= random >> 7n;
      random = BigInt.asUintN(64, random ^ (random << 17n));
      const other = Number(random & mask);
      this.swap(index, from + (other >= length ? other - length : other));
    }
  }

  private choosePivot(from: number, to: number): { pivot: number; hint: SortedHint } {
    const quarter = Math.trunc((to - from) / 4);
    let swaps = 0;
    const median = (first: number, second: number, third: number): number => {
      const order = (left: number, right: number): [number, number] => {
        if (!this.less(right, left)) return [left, right];
        swaps += 1;
        return [right, left];
      };
      let [low, middle] = order(first, second);
      [middle] = order(middle, third);
      [low, middle] = order(low, middle);
      return middle;
    };
    let candidates = [from + quarter, from + quarter * 2, from + quarter * 3] as [number, number, number];
    if (to - from >= minNintherLength) {
      candidates = candidates.map((candidate) => median(candidate - 1, candidate, candidate + 1)) as [number, number, number];
    }
    const pivot = median(...candidates);
    return { pivot, hint: swaps === 0 ? "increasing" : swaps === maxSwaps ? "decreasing" : "unknown" };
  }
}
