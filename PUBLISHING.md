# 发布到 VS Code 插件市场 — 操作手册

> 状态（截至准备时）：包已备齐（图标、LICENSE、横幅都已补上），只差你的**发布者 ID**和**发布令牌**。
> 两者都归你的微软账号，我无法代注册、也不能代填令牌。下面第 1–2 步请你完成，完成后把 Publisher ID 告诉我
> （**令牌不要发到对话中**），并按第 3 步把令牌存入本机环境变量，我来校验并执行发布。

## 背景说明（2026 年的变化）

- 2026 年 12 月 1 日起，Azure DevOps 的**全局 PAT**（Organization 选「All accessible organizations」）已退役。
- 官方现在推荐 GitHub Actions 的 **Trusted Publishing**（联邦身份、无令牌）做长期发布；但本项目目前不在 GitHub 仓库里。
- 本地首次发布仍可用**组织作用域 PAT**（选一个具体组织 + Marketplace → Manage 权限）作为临时方案，
  微软 Marketplace 团队已确认该方式可用（`microsoft/vscode-docs#10526`）。将来迁移到 GitHub 后再切 Trusted Publishing。

## 第 1 步：注册 Publisher（一次性）

1. 打开 <https://marketplace.visualstudio.com/manage>，用微软账号登录（没有微软账号先注册一个）。
2. 左侧点 **Create publisher**。
3. 填写：
   - **ID**：你想要的发布者唯一标识，例如 `your-name` 或品牌名。只能用小写字母、数字和连字符，**创建后不可更改**，会出现在市场链接 `marketplace.visualstudio.com/items?itemName=<ID>.git-head-diff-highlighter` 里。
   - **Name**：展示给用户看的作者名（可以是中文名/品牌名）。
4. 点 **Create**。
5. 把 **ID** 告诉我（不需要告诉我密码或令牌）。

## 第 2 步：创建组织作用域 PAT

1. 打开 <https://dev.azure.com>，用**同一个微软账号**登录。若提示创建组织，随便起名创建一个（组织只是用来签发 PAT，和 Publisher 不需要对应）。
2. 右上角点你的头像 → **User settings → Personal access tokens**。
3. 点 **New Token**，填写：
   - **Name**：`vscode-publish`（便于识别，用途单一、过期后就删）
   - **Organization**：选**一个具体组织**（不要选 All accessible organizations — 那是已退役的全局 PAT）
   - **Expiration**：建议 90 天或按需；过期后重新建一个即可
   - **Scopes**：选 **Custom defined** → **Show all scopes** → 勾选 **Marketplace → Manage**
4. 点 **Create**，页面只会显示一次令牌，立即复制保存到安全位置。**不要把令牌粘贴到对话、截图或提交到代码中。**

## 第 3 步：把令牌存入本机环境变量（不要发给我看）

在本机 PowerShell 里执行（把 `<PAT>` 换成你刚复制的令牌）：

```powershell
[Environment]::SetEnvironmentVariable('VSCE_PAT', '<PAT>', 'User')
```

然后回复我一句「Publisher ID 是 xxx，PAT 已设置」。我会依次执行：
改 `package.json` 的 `publisher` → `npx @vscode/vsce verify-pat <ID>` 校验 → 编译测试 → `npx @vscode/vsce publish` 发布 → 返回市场链接。

> 为什么要走环境变量而不是把令牌发我？PAT 等于你发布者账号的钥匙，发到对话里就泄露了；
> 存到你自己机器的用户环境变量里，我这边的命令能读到它完成发布，但看不到、也转发不了内容。

## 发布后

- 市场链接：`https://marketplace.visualstudio.com/items?itemName=<PublisherID>.git-head-diff-highlighter`
  （发布后通常几分钟内插件页面可访问，VS Code 扩展视图里搜索插件名也能搜到。）
- 升级版本：改 `package.json` 的 `version`（再 `vsce publish`），或 `npx @vscode/vsce publish minor` 一并递增。
- 下架/删除：管理页的 More Actions → Unpublish（下架保留数据）/ Remove（删除不可逆且名字被永久占用，慎用）。
- 可选增强：给 `package.json` 补 `repository`（需真实 GitHub/GitLab 仓库地址，我不会编造链接）、
  在 README 里放 HTTPS 截图、成为 Verified Publisher（需域名验证且发布满 6 个月，见官方文档）。
