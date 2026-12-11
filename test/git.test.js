const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { diffLines, splitLines } = require('../out/diff');
const {
  findRepoRoot,
  getHeadContent,
  getHeadSha,
  toRepoRelativePath,
  clearGitCache,
} = require('../out/git');

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function makeRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-head-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  return dir;
}

test('真实仓库：相对 HEAD 的修改与新增行', async (t) => {
  const repo = makeRepo(t);
  const file = path.join(repo, 'file.txt');
  fs.writeFileSync(file, 'alpha\nbeta\ngamma\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'init');

  // 工作区改动：一行被改、一行新增（内容等同编辑器缓冲区）
  fs.writeFileSync(file, 'alpha\nBETA\ngamma\ndelta\n');
  clearGitCache();

  const root = await findRepoRoot(repo);
  assert.ok(root, '应找到仓库根');
  assert.equal(toRepoRelativePath(root, file), 'file.txt');
  const sha = await getHeadSha(root);
  assert.match(sha, /^[0-9a-f]{40}$/);

  const baseline = await getHeadContent(root, 'file.txt');
  assert.deepEqual(splitLines(baseline), ['alpha', 'beta', 'gamma']);

  const r = diffLines(splitLines(baseline), splitLines(fs.readFileSync(file, 'utf8')));
  assert.deepEqual(r.modifiedLines, [1]);
  assert.deepEqual(r.addedLines, [3]);
  assert.equal(r.insertions, 2);
  assert.equal(r.deletions, 1);
});

test('强制刷新绕过 sha 缓存拿到新提交（提交后高亮不延迟的回归）', async (t) => {
  const repo = makeRepo(t);
  const file = path.join(repo, 'file.txt');
  fs.writeFileSync(file, 'one\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'first');
  clearGitCache();

  const root = await findRepoRoot(repo);
  const sha1 = await getHeadSha(root);
  assert.ok(sha1);

  // 外部再提交一次；普通读可能还命中 3 秒缓存，强制刷新必须拿到新 sha 与新基线
  fs.writeFileSync(file, 'two\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'second');
  const sha2 = await getHeadSha(root, true);
  assert.ok(sha2);
  assert.notEqual(sha2, sha1);
  assert.equal(await getHeadSha(root), sha2);
  assert.deepEqual(splitLines(await getHeadContent(root, 'file.txt')), ['two']);
});

test('子目录文件相对路径正确；未跟踪文件无 HEAD 内容', async (t) => {
  const repo = makeRepo(t);
  fs.mkdirSync(path.join(repo, 'sub'));
  const tracked = path.join(repo, 'sub', 'nested.txt');
  fs.writeFileSync(tracked, 'x\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'init');

  const root = await findRepoRoot(path.join(repo, 'sub'));
  assert.equal(toRepoRelativePath(root, tracked), 'sub/nested.txt');
  assert.equal(await getHeadContent(root, 'sub/nested.txt'), 'x\n');
  assert.equal(await getHeadContent(root, 'sub/untracked.txt'), null);
});

test('非 Git 目录返回 null', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-head-notrepo-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  clearGitCache();
  assert.equal(await findRepoRoot(dir), null);
});
