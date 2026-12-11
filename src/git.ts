/**
 * Git 调用封装（不依赖 vscode API，可独立单测）。
 * 依赖系统 PATH 中的 git；所有调用都走 execFile 参数数组，无 shell 拼接。
 */
import { execFile } from 'node:child_process';
import * as path from 'node:path';

const MAX_BUFFER = 64 * 1024 * 1024;

function runGit(args: string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      { cwd, encoding: 'utf8', maxBuffer: MAX_BUFFER },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(stderr || error.message));
        } else {
          resolve(stdout);
        }
      },
    );
  });
}

/** 目录 -> 仓库根目录；非仓库返回 null。结果长期缓存，可用 clearGitCache() 使失效。 */
const rootCache = new Map<string, string | null>();

export async function findRepoRoot(dir: string): Promise<string | null> {
  const cached = rootCache.get(dir);
  if (cached !== undefined) {
    return cached;
  }
  let root: string | null = null;
  try {
    const out = await runGit(['rev-parse', '--show-toplevel'], dir);
    root = out.trim() || null;
  } catch {
    root = null;
  }
  rootCache.set(dir, root);
  return root;
}

/** 文件相对仓库根的路径（POSIX 分隔符），不在仓库内返回 null。 */
export function toRepoRelativePath(repoRoot: string, filePath: string): string | null {
  const rel = path.relative(repoRoot, filePath);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return null;
  }
  return rel.split(path.sep).join('/');
}

/**
 * 当前 HEAD 的 sha（无提交时为 null）。
 * 结果短时缓存（3 秒）：编辑时的高频刷新不反复启 git 进程。
 * forceRefresh=true 跳过缓存直接查 git（窗口聚焦/轮询探活时用，避免拿到旧 sha）。
 * 注意：git commit 不改 .git/HEAD 文件本身，而是更新 .git/refs/heads/<分支>，
 * 外部提交的感知主要靠监听 refs，缓存失效也由此触发。
 */
const shaCache = new Map<string, { sha: string | null; expiresAt: number }>();
const SHA_TTL_MS = 3000;

export async function getHeadSha(
  repoRoot: string,
  forceRefresh = false,
): Promise<string | null> {
  const hit = shaCache.get(repoRoot);
  if (!forceRefresh && hit && hit.expiresAt > Date.now()) {
    return hit.sha;
  }
  let sha: string | null = null;
  try {
    const out = await runGit(['rev-parse', '--verify', 'HEAD'], repoRoot);
    sha = out.trim() || null;
  } catch {
    sha = null;
  }
  shaCache.set(repoRoot, { sha, expiresAt: Date.now() + SHA_TTL_MS });
  return sha;
}

/** 以 HEAD 的 sha 为键缓存文件内容：同一提交内同一文件不会变。 */
const contentCache = new Map<string, string>();

/**
 * 取 `git show HEAD:<相对路径>` 的内容。
 * 文件未被 HEAD 跟踪（新文件）或仓库尚无提交时返回 null，调用方按「空基线」处理。
 */
export async function getHeadContent(
  repoRoot: string,
  relPath: string,
): Promise<string | null> {
  const sha = await getHeadSha(repoRoot);
  if (!sha) {
    return null;
  }
  const key = `${sha}:${relPath}`;
  const hit = contentCache.get(key);
  if (hit !== undefined) {
    return hit;
  }
  let content: string | null = null;
  try {
    content = await runGit(['show', `HEAD:${relPath}`], repoRoot);
  } catch {
    return null; // 未跟踪的新文件等情形
  }
  if (contentCache.size > 64) {
    contentCache.clear();
  }
  contentCache.set(key, content);
  return content;
}

export function clearGitCache(): void {
  rootCache.clear();
  shaCache.clear();
}

/** 粗略的二进制判定：前 8KB 出现 NUL 字节。 */
export function looksBinary(content: string): boolean {
  return content.slice(0, 8192).includes('\0');
}
