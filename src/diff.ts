/**
 * 纯行级 diff 逻辑（不依赖 vscode API，可独立单测）。
 *
 * 思路：Myers 最短编辑脚本，但先裁掉公共前缀/后缀（编辑场景下改动通常是局部的，
 * 裁剪后中间段极小）；中间段过大（如整文件重写）时退化为「整段替换」，
 * 避免 Myers 的回溯表爆炸。
 */

export interface DiffResult {
  /** 新增行在新文本中的行号（0 起） */
  addedLines: number[];
  /** 被改写的行在新文本中的行号（0 起）：新老行一一替换的那部分 */
  modifiedLines: number[];
  /** 每处变更的起始行（新文本行号，0 起），含纯删除所在位置，已排序去重 */
  changeStarts: number[];
  insertions: number;
  deletions: number;
}

interface Op {
  type: 'equal' | 'delete' | 'insert';
  oldIndex: number;
  newIndex: number;
}

function lineKey(line: string, ignoreWhitespace: boolean): string {
  return ignoreWhitespace ? line.trim().replace(/\s+/g, ' ') : line;
}

/** 把文本拆成行；统一换行符，去掉末尾换行符产生的假空行。 */
export function splitLines(content: string): string[] {
  if (content === '') {
    return [];
  }
  const normalized = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n');
  if (normalized.endsWith('\n')) {
    lines.pop();
  }
  return lines;
}

/**
 * Myers 算法：返回把 a 变成 b 的最短编辑脚本（均为 key 数组）。
 * 仅供中间段调用，且中间段一侧为空时由上层直接处理。
 */
function myersOps(a: string[], b: string[]): Op[] {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  const offset = max;
  let v = new Array<number>(2 * max + 1).fill(0);
  const trace: number[][] = [];

  let foundD = -1;
  outer: for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[k - 1 + offset] < v[k + 1 + offset])) {
        x = v[k + 1 + offset];
      } else {
        x = v[k - 1 + offset] + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[k + offset] = x;
      if (x >= n && y >= m) {
        foundD = d;
        break outer;
      }
    }
  }

  const ops: Op[] = [];
  let x = n;
  let y = m;
  for (let d = foundD; d >= 0; d--) {
    const vv = trace[d];
    const k = x - y;
    let prevK: number;
    if (k === -d || (k !== d && vv[k - 1 + offset] < vv[k + 1 + offset])) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = vv[prevK + offset];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      ops.push({ type: 'equal', oldIndex: x - 1, newIndex: y - 1 });
      x--;
      y--;
    }
    if (d === 0) {
      break;
    }
    if (y === prevY) {
      ops.push({ type: 'delete', oldIndex: x - 1, newIndex: y });
      x--;
    } else {
      ops.push({ type: 'insert', oldIndex: x, newIndex: y - 1 });
      y--;
    }
  }
  ops.reverse();
  return ops;
}

const MAX_MYERS_PRODUCT = 9_000_000; // 中间段 a.length*b.length 超过此值退化为整段替换

/** 对比老文本（HEAD）与新文本（当前缓冲区），返回高亮所需的行分类。 */
export function diffLines(
  oldLines: string[],
  newLines: string[],
  ignoreWhitespace = false,
): DiffResult {
  const aKeys = oldLines.map((l) => lineKey(l, ignoreWhitespace));
  const bKeys = newLines.map((l) => lineKey(l, ignoreWhitespace));

  // 裁掉公共前缀
  let prefix = 0;
  while (
    prefix < aKeys.length &&
    prefix < bKeys.length &&
    aKeys[prefix] === bKeys[prefix]
  ) {
    prefix++;
  }
  // 裁掉公共后缀
  let suffix = 0;
  while (
    suffix < aKeys.length - prefix &&
    suffix < bKeys.length - prefix &&
    aKeys[aKeys.length - 1 - suffix] === bKeys[bKeys.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midA = aKeys.slice(prefix, aKeys.length - suffix);
  const midB = bKeys.slice(prefix, bKeys.length - suffix);

  const ops: Op[] = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ type: 'equal', oldIndex: i, newIndex: i });
  }

  if (midA.length === 0) {
    for (let j = 0; j < midB.length; j++) {
      ops.push({
        type: 'insert',
        oldIndex: prefix,
        newIndex: prefix + j,
      });
    }
  } else if (midB.length === 0) {
    for (let i = 0; i < midA.length; i++) {
      ops.push({
        type: 'delete',
        oldIndex: prefix + i,
        newIndex: prefix,
      });
    }
  } else if (midA.length * midB.length > MAX_MYERS_PRODUCT) {
    // 超大中间段：整段替换（old 全删、new 全插），分类时归入同一变更块
    for (let i = 0; i < midA.length; i++) {
      ops.push({ type: 'delete', oldIndex: prefix + i, newIndex: prefix });
    }
    for (let j = 0; j < midB.length; j++) {
      ops.push({
        type: 'insert',
        oldIndex: prefix + midA.length,
        newIndex: prefix + j,
      });
    }
  } else {
    for (const op of myersOps(midA, midB)) {
      ops.push({
        type: op.type,
        oldIndex: op.oldIndex < 0 ? prefix : prefix + op.oldIndex,
        newIndex: op.newIndex < 0 ? prefix : prefix + op.newIndex,
      });
    }
  }

  const suffixStartNew = bKeys.length - suffix;
  for (let i = 0; i < suffix; i++) {
    ops.push({
      type: 'equal',
      oldIndex: aKeys.length - suffix + i,
      newIndex: suffixStartNew + i,
    });
  }

  // 按「连续非 equal 块」分类：块内被替换的前若干行算 modified，其余插入算 added
  const result: DiffResult = {
    addedLines: [],
    modifiedLines: [],
    changeStarts: [],
    insertions: 0,
    deletions: 0,
  };

  let blockInserted: number[] = [];
  let blockDeleted = 0;
  let newCursor = 0; // 当前处理到的新行位置（删除块定位用）

  const flushBlock = () => {
    if (blockInserted.length === 0 && blockDeleted === 0) {
      return;
    }
    result.insertions += blockInserted.length;
    result.deletions += blockDeleted;
    if (blockInserted.length > 0) {
      const modifiedCount = Math.min(blockInserted.length, blockDeleted);
      result.modifiedLines.push(...blockInserted.slice(0, modifiedCount));
      result.addedLines.push(...blockInserted.slice(modifiedCount));
      result.changeStarts.push(blockInserted[0]);
    } else if (newLines.length > 0) {
      // 纯删除：无行可着色，停靠在被删位置的下一行（供跳转/计数）
      result.changeStarts.push(Math.min(newCursor, newLines.length - 1));
    }
    blockInserted = [];
    blockDeleted = 0;
  };

  for (const op of ops) {
    if (op.type === 'equal') {
      flushBlock();
      newCursor = op.newIndex + 1;
    } else if (op.type === 'insert') {
      blockInserted.push(op.newIndex);
      newCursor = op.newIndex + 1;
    } else {
      blockDeleted++;
    }
  }
  flushBlock();

  result.addedLines.sort((x, y) => x - y);
  result.modifiedLines.sort((x, y) => x - y);
  result.changeStarts = [...new Set(result.changeStarts)].sort((x, y) => x - y);
  return result;
}
