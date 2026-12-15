import * as path from 'node:path';
import * as vscode from 'vscode';
import { diffLines, splitLines, type DiffResult } from './diff';
import {
  clearGitCache,
  findRepoRoot,
  getHeadContent,
  getHeadSha,
  looksBinary,
  toRepoRelativePath,
} from './git';

const CONFIG_SECTION = 'gitDiffHighlight';
const HEAD_SCHEME = 'git-head';

function cfg<T>(key: string, fallback: T): T {
  return vscode.workspace.getConfiguration(CONFIG_SECTION).get<T>(key, fallback);
}

/** 会话级开关覆盖：命令切换时只影响当前窗口，不回写用户设置。 */
let enabledOverride: boolean | undefined;
function isEnabled(): boolean {
  return enabledOverride ?? cfg<boolean>('enabled', true);
}

/** 配置/HEAD 变化时递增，进行中的异步刷新据此丢弃过期结果。 */
let epoch = 0;

let addedType: vscode.TextEditorDecorationType;
let modifiedType: vscode.TextEditorDecorationType;
let statusBar: vscode.StatusBarItem;

interface StoredResult extends DiffResult {
  headSha: string | null;
}

const resultByUri = new Map<string, StoredResult>();
const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
const headUriByDocUri = new Map<string, vscode.Uri>();
const headChangeEmitter = new vscode.EventEmitter<vscode.Uri>();
/** 每个仓库上次已知的 HEAD sha（探活对比用；无记录为 undefined）。 */
const lastKnownShaByRoot = new Map<string, string | null>();

function makeDecorationTypes(): void {
  addedType?.dispose();
  modifiedType?.dispose();
  const base = {
    isWholeLine: true,
    overviewRulerLane: vscode.OverviewRulerLane.Right,
  };
  try {
    addedType = vscode.window.createTextEditorDecorationType({
      ...base,
      backgroundColor: cfg<string>(
        'added.backgroundColor',
        'rgba(46,160,67,0.18)',
      ),
      overviewRulerColor: cfg<string>(
        'added.overviewRulerColor',
        'rgba(46,160,67,0.85)',
      ),
    });
    modifiedType = vscode.window.createTextEditorDecorationType({
      ...base,
      backgroundColor: cfg<string>(
        'modified.backgroundColor',
        'rgba(210,153,34,0.20)',
      ),
      overviewRulerColor: cfg<string>(
        'modified.overviewRulerColor',
        'rgba(210,153,34,0.90)',
      ),
    });
  } catch {
    // 设置里颜色写坏时退回默认配色
    addedType = vscode.window.createTextEditorDecorationType({
      ...base,
      backgroundColor: 'rgba(46,160,67,0.18)',
      overviewRulerColor: 'rgba(46,160,67,0.85)',
    });
    modifiedType = vscode.window.createTextEditorDecorationType({
      ...base,
      backgroundColor: 'rgba(210,153,34,0.20)',
      overviewRulerColor: 'rgba(210,153,34,0.90)',
    });
  }
}

function clearEditorDecorations(editor: vscode.TextEditor): void {
  editor.setDecorations(addedType, []);
  editor.setDecorations(modifiedType, []);
}

function makeHeadUri(fsPath: string): vscode.Uri {
  return vscode.Uri.from({
    scheme: HEAD_SCHEME,
    path: '/',
    query: encodeURIComponent(fsPath),
  });
}

function shortSha(sha: string | null): string {
  return sha ? sha.slice(0, 7) : '(尚无提交)';
}

function hoverText(kind: 'added' | 'modified', sha: string | null, isNewFile: boolean): vscode.MarkdownString {
  const md = new vscode.MarkdownString();
  if (isNewFile) {
    md.appendMarkdown(
      sha
        ? `**新增** — 该文件在 HEAD（${shortSha(sha)}）中不存在（新文件）`
        : '**新增** — 仓库尚无提交，整文件视为新增',
    );
  } else if (kind === 'added') {
    md.appendMarkdown(`**新增行** — 相对 HEAD（${shortSha(sha)}）新增`);
  } else {
    md.appendMarkdown(`**修改行** — 相对 HEAD（${shortSha(sha)}）被改写`);
  }
  return md;
}

/** 刷新单个编辑器；async 期间文档版本或 epoch 变了就放弃本次结果。 */
async function updateEditor(editor: vscode.TextEditor): Promise<void> {
  const doc = editor.document;
  if (doc.uri.scheme !== 'file') {
    return;
  }
  const uriKey = doc.uri.toString();
  if (!isEnabled()) {
    clearEditorDecorations(editor);
    resultByUri.delete(uriKey);
    if (editor === vscode.window.activeTextEditor) {
      statusBar.hide();
    }
    return;
  }

  const version = doc.version;
  const myEpoch = epoch;
  const fsPath = doc.uri.fsPath;

  // 收集当前缓冲区行（包含未保存的修改）。用 splitLines 与 HEAD 侧保持同一套归一化：
  // 逐行收集（doc.lineAt）会在文件以换行结尾时多出一个假空行，使公共后缀永远匹配不上
  // （中间段被拖到文件末尾、插入点后的行全被误标），且该空行本身也会被误标为新增。
  const newLines = splitLines(doc.getText());
  const totalChars = newLines.reduce((sum, l) => sum + l.length, 0);
  const maxChars = cfg<number>('maxFileSizeKB', 1024) * 1024;
  if (totalChars > maxChars || looksBinary(newLines.slice(0, 200).join('\n'))) {
    clearEditorDecorations(editor);
    resultByUri.delete(uriKey);
    if (editor === vscode.window.activeTextEditor) {
      statusBar.hide();
    }
    return;
  }

  const repoRoot = await findRepoRoot(path.dirname(fsPath));
  const relPath = repoRoot ? toRepoRelativePath(repoRoot, fsPath) : null;
  if (!repoRoot || !relPath) {
    if (doc.version !== version || epoch !== myEpoch) {
      return;
    }
    clearEditorDecorations(editor);
    resultByUri.delete(uriKey);
    if (editor === vscode.window.activeTextEditor) {
      statusBar.hide();
    }
    return;
  }

  const sha = await getHeadSha(repoRoot);
  const baseline = sha ? await getHeadContent(repoRoot, relPath) : null;

  if (doc.version !== version || epoch !== myEpoch) {
    return;
  }
  lastKnownShaByRoot.set(repoRoot, sha);

  const isNewFile = baseline === null;
  const oldLines = baseline === null ? [] : splitLines(baseline);
  const diff = diffLines(
    oldLines,
    newLines,
    cfg<boolean>('ignoreWhitespace', false),
  );

  const toDecorations = (
    lines: number[],
    kind: 'added' | 'modified',
  ): vscode.DecorationOptions[] =>
    lines
      .filter((line) => line < doc.lineCount)
      .map((line) => ({
        range: new vscode.Range(line, 0, line, doc.lineAt(line).text.length),
        hoverMessage: hoverText(kind, sha, isNewFile),
      }));

  editor.setDecorations(addedType, toDecorations(diff.addedLines, 'added'));
  editor.setDecorations(modifiedType, toDecorations(diff.modifiedLines, 'modified'));
  resultByUri.set(uriKey, { ...diff, headSha: sha });

  if (editor === vscode.window.activeTextEditor) {
    updateStatusBar(diff, relPath, sha);
  }
}

function updateStatusBar(diff: DiffResult, relPath: string, sha: string | null): void {
  if (!cfg<boolean>('showStatusBar', true)) {
    statusBar.hide();
    return;
  }
  statusBar.tooltip = `相对 HEAD（${shortSha(sha)}）的改动 — ${relPath}\n点击打开对比视图`;
  if (diff.insertions === 0 && diff.deletions === 0) {
    statusBar.text = '$(check) HEAD 无改动';
  } else {
    statusBar.text = `$(diff) +${diff.insertions} -${diff.deletions} vs HEAD`;
  }
  statusBar.show();
}

function refreshVisibleEditors(): void {
  for (const editor of vscode.window.visibleTextEditors) {
    void updateEditor(editor);
  }
}

function invalidateEverything(): void {
  epoch++;
  clearGitCache();
  lastKnownShaByRoot.clear();
  for (const uri of headUriByDocUri.values()) {
    headChangeEmitter.fire(uri);
  }
  refreshVisibleEditors();
}

/**
 * 绕过 sha 缓存查一次当前 HEAD，与「上次已知」不同才全量刷新。
 * 供窗口重新聚焦、定时轮询兜底调用：正常情况由 .git/refs 监听先触发，
 * 监听万一漏报（被 watcherExclude 等设置挡住）时这里在数秒内补上。
 */
async function checkForHeadChange(): Promise<boolean> {
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.document.uri.scheme !== 'file') {
    return false;
  }
  const root = await findRepoRoot(path.dirname(editor.document.uri.fsPath));
  if (!root) {
    return false;
  }
  const sha = await getHeadSha(root, true);
  const known = lastKnownShaByRoot.get(root);
  if (known === undefined) {
    lastKnownShaByRoot.set(root, sha);
    return false;
  }
  if (known === sha) {
    return false;
  }
  invalidateEverything();
  return true;
}

function scheduleUpdate(doc: vscode.TextDocument): void {
  const key = doc.uri.toString();
  const existing = debounceTimers.get(key);
  if (existing) {
    clearTimeout(existing);
  }
  const delay = cfg<number>('debounceMs', 300);
  debounceTimers.set(
    key,
    setTimeout(() => {
      debounceTimers.delete(key);
      for (const editor of vscode.window.visibleTextEditors) {
        if (editor.document.uri.toString() === key) {
          void updateEditor(editor);
        }
      }
    }, delay),
  );
}

async function gotoChange(direction: 1 | -1): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.document.uri.scheme !== 'file') {
    return;
  }
  const key = editor.document.uri.toString();
  if (!resultByUri.has(key)) {
    await updateEditor(editor);
  }
  const result = resultByUri.get(key);
  if (!result || result.changeStarts.length === 0) {
    void vscode.window.showInformationMessage('当前文件相对 HEAD 没有改动。');
    return;
  }
  const cursor = editor.selection.active.line;
  let target: number;
  if (direction > 0) {
    target = result.changeStarts.find((l) => l > cursor) ?? result.changeStarts[0];
  } else {
    target =
      [...result.changeStarts].reverse().find((l) => l < cursor) ??
      result.changeStarts[result.changeStarts.length - 1];
  }
  const line = target < editor.document.lineCount ? target : editor.document.lineCount - 1;
  const col = editor.document.lineAt(line).firstNonWhitespaceCharacterIndex;
  const pos = new vscode.Position(line, col);
  editor.selection = new vscode.Selection(pos, pos);
  editor.revealRange(
    new vscode.Range(line, 0, line, editor.document.lineAt(line).text.length),
    vscode.TextEditorRevealType.InCenterIfOutsideViewport,
  );
  editor.show();
}

export function activate(context: vscode.ExtensionContext): void {
  makeDecorationTypes();
  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBar.command = 'gitDiffHighlight.openDiff';

  const provider = vscode.workspace.registerTextDocumentContentProvider(HEAD_SCHEME, {
    provideTextDocumentContent: async (uri) => {
      const fsPath = decodeURIComponent(uri.query);
      const root = await findRepoRoot(path.dirname(fsPath));
      if (!root) {
        return '';
      }
      const relPath = toRepoRelativePath(root, fsPath);
      if (!relPath) {
        return '';
      }
      return (await getHeadContent(root, relPath)) ?? '';
    },
    onDidChange: headChangeEmitter.event,
  });

  // git commit 不改 .git/HEAD（里面只是 "ref: refs/heads/main"），
  // 真正被更新的是 .git/refs/heads/<分支>（或 pack 后的 packed-refs）。
  // 之前的版本只盯 .git/HEAD，提交后收不到事件、高亮停在旧基线——这里必须包含 refs。
  const watchers: vscode.FileSystemWatcher[] = [];
  for (const pattern of ['**/.git/HEAD', '**/.git/refs/**', '**/.git/packed-refs']) {
    const watcher = vscode.workspace.createFileSystemWatcher(pattern);
    const onChange = () => invalidateEverything();
    watcher.onDidChange(onChange);
    watcher.onDidCreate(onChange);
    watcher.onDidDelete(onChange);
    watchers.push(watcher);
  }

  // 兜底轮询：监听漏报时也能感知外部提交。只发一次 rev-parse 探活，
  // HEAD 没变时什么都不做；变了才走 invalidateEverything 全量刷新。
  const pollTimer = setInterval(() => {
    void checkForHeadChange();
  }, 5000);

  const subscriptions: vscode.Disposable[] = [
    statusBar,
    provider,
    { dispose: () => clearInterval(pollTimer) },
    { dispose: () => addedType.dispose() },
    { dispose: () => modifiedType.dispose() },
    ...watchers,
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (editor) {
        void updateEditor(editor);
      } else {
        statusBar.hide();
      }
    }),
    vscode.window.onDidChangeVisibleTextEditors(() => refreshVisibleEditors()),
    vscode.window.onDidChangeWindowState((e) => {
      // 在外部终端提交后切回 VS Code 时立即探活（仅 HEAD 变了才刷新）
      if (e.focused) {
        void checkForHeadChange();
      }
    }),
    vscode.workspace.onDidChangeTextDocument((e) => {
      const visible = vscode.window.visibleTextEditors.some(
        (editor) => editor.document === e.document,
      );
      if (visible) {
        scheduleUpdate(e.document);
      }
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      const matched = vscode.window.visibleTextEditors.filter(
        (editor) => editor.document === doc,
      );
      if (matched.length === 0) {
        return;
      }
      // 保存瞬间 HEAD 可能刚被外部提交，绕过 3 秒 sha 缓存，按最新基线刷新
      clearGitCache();
      epoch++;
      for (const editor of matched) {
        void updateEditor(editor);
      }
    }),
    vscode.workspace.onDidCloseTextDocument((doc) => {
      const key = doc.uri.toString();
      const timer = debounceTimers.get(key);
      if (timer) {
        clearTimeout(timer);
        debounceTimers.delete(key);
      }
      resultByUri.delete(key);
      headUriByDocUri.delete(key);
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration(CONFIG_SECTION)) {
        return;
      }
      makeDecorationTypes();
      if (e.affectsConfiguration(`${CONFIG_SECTION}.enabled`)) {
        enabledOverride = undefined;
      }
      epoch++;
      refreshVisibleEditors();
    }),
    vscode.commands.registerCommand('gitDiffHighlight.refresh', () => {
      invalidateEverything();
    }),
    vscode.commands.registerCommand('gitDiffHighlight.toggle', () => {
      enabledOverride = !isEnabled();
      epoch++;
      if (!enabledOverride) {
        for (const editor of vscode.window.visibleTextEditors) {
          clearEditorDecorations(editor);
        }
        resultByUri.clear();
        statusBar.hide();
      } else {
        refreshVisibleEditors();
      }
      void vscode.window.setStatusBarMessage(
        enabledOverride ? 'Git HEAD 高亮：已开启' : 'Git HEAD 高亮：已关闭',
        1500,
      );
    }),
    vscode.commands.registerCommand('gitDiffHighlight.openDiff', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document.uri.scheme !== 'file') {
        void vscode.window.showWarningMessage('请先打开一个本地文件再查看 HEAD 对比。');
        return;
      }
      const headUri = makeHeadUri(editor.document.uri.fsPath);
      headUriByDocUri.set(editor.document.uri.toString(), headUri);
      const title = `${path.basename(editor.document.uri.fsPath)} (HEAD ↔ 当前)`;
      await vscode.commands.executeCommand('vscode.openDiff', headUri, editor.document.uri, title);
    }),
    vscode.commands.registerCommand('gitDiffHighlight.nextChange', () => gotoChange(1)),
    vscode.commands.registerCommand('gitDiffHighlight.prevChange', () => gotoChange(-1)),
  ];
  context.subscriptions.push(...subscriptions);

  refreshVisibleEditors();
}

export function deactivate(): void {
  for (const timer of debounceTimers.values()) {
    clearTimeout(timer);
  }
  debounceTimers.clear();
  resultByUri.clear();
  lastKnownShaByRoot.clear();
}
