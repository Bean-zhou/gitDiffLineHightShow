const { test } = require('node:test');
const assert = require('node:assert/strict');
const { diffLines, splitLines } = require('../out/diff');

test('splitLines: 统一换行并去掉末尾假空行', () => {
  assert.deepEqual(splitLines('a\r\nb\n'), ['a', 'b']);
  assert.deepEqual(splitLines('a\rb'), ['a', 'b']);
  assert.deepEqual(splitLines(''), []);
  assert.deepEqual(splitLines('a\n\n'), ['a', '']);
  assert.deepEqual(splitLines('a'), ['a']);
});

test('无改动', () => {
  const r = diffLines(['a', 'b'], ['a', 'b']);
  assert.equal(r.insertions, 0);
  assert.equal(r.deletions, 0);
  assert.deepEqual(r.addedLines, []);
  assert.deepEqual(r.modifiedLines, []);
  assert.deepEqual(r.changeStarts, []);
});

test('修改一行 + 末尾新增一行', () => {
  const r = diffLines(
    ['one', 'two', 'three', 'four', 'five'],
    ['one', 'TWO', 'three', 'four', 'five', 'six'],
  );
  assert.deepEqual(r.modifiedLines, [1]);
  assert.deepEqual(r.addedLines, [5]);
  assert.equal(r.insertions, 2);
  assert.equal(r.deletions, 1);
  assert.deepEqual(r.changeStarts, [1, 5]);
});

test('纯删除只计数，定位停在被删处下一行', () => {
  const r = diffLines(['a', 'b', 'c'], ['a', 'c']);
  assert.deepEqual(r.addedLines, []);
  assert.deepEqual(r.modifiedLines, []);
  assert.equal(r.insertions, 0);
  assert.equal(r.deletions, 1);
  assert.deepEqual(r.changeStarts, [1]);
});

test('一行替换为三行：首行算修改，其余算新增', () => {
  const r = diffLines(['a', 'b', 'c'], ['a', 'x', 'y', 'z', 'c']);
  assert.deepEqual(r.modifiedLines, [1]);
  assert.deepEqual(r.addedLines, [2, 3]);
  assert.equal(r.insertions, 3);
  assert.equal(r.deletions, 1);
});

test('空基线（新文件）整文件算新增；清空文件全算删除', () => {
  const added = diffLines([], ['x', 'y']);
  assert.deepEqual(added.addedLines, [0, 1]);
  assert.equal(added.insertions, 2);

  const removed = diffLines(['x', 'y'], []);
  assert.equal(removed.deletions, 2);
  assert.deepEqual(removed.changeStarts, []);
});

test('多处改动互不干扰', () => {
  const oldLines = ['l0', 'l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7', 'l8', 'l9'];
  const newLines = ['l0', 'L1', 'l2', 'l3', 'l4', 'inserted', 'l5', 'l6', 'l7', 'l9'];
  const r = diffLines(oldLines, newLines);
  assert.deepEqual(r.modifiedLines, [1]);
  assert.deepEqual(r.addedLines, [5]);
  assert.equal(r.insertions, 2);
  assert.equal(r.deletions, 2);
});

test('ignoreWhitespace 只改缩进不算改动', () => {
  const oldLines = ['  foo();', 'bar();'];
  const newLines = ['foo();', 'bar();'];
  assert.deepEqual(diffLines(oldLines, newLines).modifiedLines, [0]);
  assert.equal(diffLines(oldLines, newLines, true).insertions, 0);
});

test('回归：大文件中间插入一行，后续行不应被误标', () => {
  const oldLines = Array.from({ length: 5000 }, (_, i) => 'line-' + i);
  const newLines = [...oldLines.slice(0, 10), 'INSERTED', ...oldLines.slice(10)];
  const r = diffLines(oldLines, newLines);
  assert.deepEqual(r.addedLines, [10]);
  assert.deepEqual(r.modifiedLines, []);
  assert.equal(r.insertions, 1);
  assert.equal(r.deletions, 0);
});

test('回归：大文件首行插入 + 末行修改，中间行不应被误标', () => {
  const oldLines = Array.from({ length: 5000 }, (_, i) => 'line-' + i);
  const newLines = ['NEW-FIRST', ...oldLines];
  newLines[5000] = 'CHANGED-LAST';
  const r = diffLines(oldLines, newLines);
  assert.deepEqual(r.addedLines, [0]);
  assert.deepEqual(r.modifiedLines, [5000]);
  assert.equal(r.insertions, 2);
  assert.equal(r.deletions, 1);
});

test('回归：缓冲区末尾假空行不拖垮大文件中间插入的对齐', () => {
  // 模拟旧收集方式：文件以换行结尾时缓冲区多一个 ''，公共后缀无法匹配，
  // 中间段一直延伸到文件末尾——此时也不能把后续行全标成改动。
  const oldLines = Array.from({ length: 5000 }, (_, i) => 'line-' + i);
  const newLines = [...oldLines.slice(0, 10), 'INSERTED', ...oldLines.slice(10), ''];
  const r = diffLines(oldLines, newLines);
  assert.deepEqual(r.addedLines, [10, 5001]);
  assert.deepEqual(r.modifiedLines, []);
  assert.equal(r.insertions, 2);
  assert.equal(r.deletions, 0);
});

test('重复行重排：至少保证插入/删除计数自洽', () => {
  const r = diffLines(['a', 'b', 'a'], ['a', 'a', 'b']);
  assert.equal(r.insertions, 1);
  assert.equal(r.deletions, 1);
});

// 确定性伪随机模糊测试：只断言分类结果的不变式
function mulberry32(seed) {
  return function () {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('模糊测试：随机变异后的计数不变式', () => {
  const rand = mulberry32(42);
  const alphabet = ['a', 'b', 'c', 'd'];
  for (let round = 0; round < 200; round++) {
    const oldLines = Array.from({ length: 30 }, () =>
      alphabet[Math.floor(rand() * alphabet.length)],
    );
    const newLines = [...oldLines];
    const mutations = Math.floor(rand() * 8);
    for (let i = 0; i < mutations; i++) {
      const op = Math.floor(rand() * 3);
      const idx = Math.floor(rand() * (newLines.length + 1));
      if (op === 0 && idx < newLines.length) {
        newLines[idx] = alphabet[Math.floor(rand() * alphabet.length)];
      } else if (op === 1) {
        newLines.splice(idx, 0, alphabet[Math.floor(rand() * alphabet.length)]);
      } else if (idx < newLines.length) {
        newLines.splice(idx, 1);
      }
    }
    const r = diffLines(oldLines, newLines);
    assert.equal(r.addedLines.length + r.modifiedLines.length, r.insertions);
    assert.equal(newLines.length - oldLines.length, r.insertions - r.deletions);
    assert.ok(r.deletions >= r.modifiedLines.length);
    const tagged = [...r.addedLines, ...r.modifiedLines].sort((x, y) => x - y);
    assert.equal(new Set(tagged).size, tagged.length);
    assert.ok(tagged.every((l) => l >= 0 && l < newLines.length));
    assert.equal(r.changeStarts.length === 0, r.insertions + r.deletions === 0);
  }
});
