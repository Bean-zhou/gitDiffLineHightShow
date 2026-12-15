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
 * maxD 为允许的最大编辑距离（按 trace 内存预算反推）；超出时返回 null，由调用方回退。
 */
function myersOps(a: string[], b: string[], maxD = Infinity): Op[] | null {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  const offset = max;
  let v = new Array<number>(2 * max + 1).fill(0);
  const trace: number[][] = [];

  let foundD = -1;
  outer: for (let d = 0; d <= max && d <= maxD; d++) {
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

  if (foundD < 0) {
    return null; // 编辑距离超过 maxD（如整段重写），交给调用方回退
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

// Myers 的 trace 每层存一份长度 2*(n+m)+1 的数组，总元素数随编辑距离 D 线性增长；
// 按此预算反推允许的最大 D。局部改动（在文件任意位置插/改几行）D 很小、总能精确对齐，
// 只有整段重写（D 接近 n+m）才回退为整段替换。旧逻辑按 n*m 设阈值会把大文件里的
// 局部插入（如第 10 行插一行、后面还有 5000 行）误判为整段替换，后续行全被标成改动。
const MAX_TRACE_ELEMENTS = 9_000_000;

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
  } else {
    const total = midA.length + midB.length;
    const maxD = Math.max(
      1,
      Math.floor(MAX_TRACE_ELEMENTS / (2 * total + 1)),
    );
    const segmentOps = myersOps(midA, midB, maxD);
    if (segmentOps) {
      for (const op of segmentOps) {
        ops.push({
          type: op.type,
          oldIndex: op.oldIndex < 0 ? prefix : prefix + op.oldIndex,
          newIndex: op.newIndex < 0 ? prefix : prefix + op.newIndex,
        });
      }
    } else {
      // 编辑距离过大（如整段重写）：整段替换（old 全删、new 全插），分类时归入同一变更块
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
