# Git HEAD 改动高亮（VS Code 插件）

## 安装，将build中的git-head-diff-highlighter-0.1.0.vsix 下载到本地，然后通过本地安装。

高亮显示**当前打开文件**相对于**最近一次 Git 提交（HEAD）**的改动：

- **新增行**整行绿色高亮
- **修改行**整行橙色高亮（在 HEAD 中被替换掉的行）
- 右侧概览标尺（minimap 右侧）同步标记，滚动再远也能定位
- 鼠标悬停在高亮行上显示说明与对比的提交短哈希
- 状态栏显示 `+新增 / -删除` 行数；无改动时显示「HEAD 无改动」
- 编辑器标题栏的 diff 图标可打开 HEAD 与当前内容的并排对比视图

## 原理

1. 用 `git show HEAD:<相对路径>` 取出该文件在 HEAD 中的内容；
2. 与编辑器**当前缓冲区**（含未保存修改）做行级 diff（Myers 算法，先裁公共前后缀）；
3. 用 VS Code 装饰器（TextEditorDecorationType）整行着色。

切换文件、编辑（防抖 300ms）、保存时自动刷新；外部提交后也会自动跟上新基线——Git 提交时更新的是 `.git/refs/heads/<分支>`（不是 `.git/HEAD` 文件本身），插件监听该引用并在窗口聚焦/定时探活时兜底校验 HEAD 有没有变，**无需手动触发**。

## 使用方式

### 本地调试（F5）

```powershell
npm install
npm run compile
code .        # 打开本目录后按 F5，在新窗口中打开任意 Git 仓库文件即可看到高亮
```

### 打包安装为 .vsix

```powershell
npm install -g @vscode/vsce
npm run compile
vsce package
code --install-extension git-head-diff-highlighter-0.1.0.vsix
```

> 发布到市场前请把 `package.json` 里的 `publisher`（现在是占位值 `local-dev`）改成你的发布者 ID。

### 命令（命令面板按标题搜「Git HEAD 高亮」）

| 命令 | 说明 |
| --- | --- |
| 刷新对比 | 清缓存并重新与 HEAD 对比 |
| 开启/关闭 | 本会话开关高亮（不改设置文件） |
| 打开 HEAD 对比视图 | 并排查看 HEAD 版本与当前版本 |
| 跳到下一处 / 上一处改动 | 在改动块间跳转（循环） |

## 设置（`gitDiffHighlight.*`）

| 设置 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 是否启用自动高亮 |
| `ignoreWhitespace` | `false` | 忽略缩进/空白差异（仅改缩进的行不算改动） |
| `debounceMs` | `300` | 编辑后延迟多久重新对比 |
| `maxFileSizeKB` | `1024` | 超过此大小不做高亮，避免卡顿 |
| `showStatusBar` | `true` | 是否在状态栏显示增删计数 |
| `added.backgroundColor` / `added.overviewRulerColor` | 绿色系 | 新增行配色 |
| `modified.backgroundColor` / `modified.overviewRulerColor` | 橙色系 | 修改行配色 |

## 行为说明与边界情况

- **新文件 / 未跟踪文件**：HEAD 中不存在，按空基线处理，整文件高亮为新增；悬停提示有说明。
- **仓库尚无提交**：同上，整文件视为新增。
- **纯删除的行**：已不存在于当前文件，无法整行着色，只计入状态栏的 `-删除` 数；「跳到下一处改动」仍能跳到删除发生的下一行。
- **被删除行与新增行相邻**时视为「修改」：替换块中前 `min(新增, 删除)` 行橙色，其余新增行绿色。
- **未保存的修改会立刻参与对比**（对比的是缓冲区，不是磁盘文件）。
- **二进制文件、超限文件**跳过高亮；非本地文件（虚拟文档等）和非 Git 仓库文件不处理。
- 需要系统 `PATH` 中有 `git`；实现不执行任何写仓库的命令（不会 `add`/`commit`）。
- 末尾换行符的有无不单独计为一行改动。

## 开发

```powershell
npm run compile   # tsc 编译到 out/
npm test          # 编译后运行 node:test（diff 单测 + 真实临时 Git 仓库集成测试）
```

结构：

| 文件 | 说明 |
| --- | --- |
| `src/extension.ts` | VS Code 侧逻辑：装饰器、状态栏、命令、事件监听、HEAD 虚拟文档 |
| `src/diff.ts` | 纯行级 diff（Myers + 前后缀裁剪），不依赖 vscode API |
| `src/git.ts` | `git show/rev-parse` 封装与缓存，不依赖 vscode API |
| `test/` | `node --test` 测试（需 git 在 PATH 中） |
