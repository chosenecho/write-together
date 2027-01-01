<p align="center"><img src="icons/icon.png" width="88" alt="一起写作图标"></p>

# 一起写作 · Write Together

在 DeepSeek Harness 里，选中一段让 AI 润色，自己接着写，还能单独撤销 AI 的修改。

[一起试试](https://github.com/ChosenEcho/try-together) · [数据与隐私](https://github.com/ChosenEcho/try-together/blob/main/document/privacy.md) · [常见问题](#常见问题) · [反馈问题](https://github.com/ChosenEcho/try-together/issues/new/choose)

<a id="试着写一篇回家的路"></a>

## 先试一次

1. 在普通对话里说「写一篇《回家的路》，从末班车进站写起，三段就好，放到右边。」在右侧写作编辑器里查看初稿。
2. 选中结尾，点「引用」，发送「给我两个更含蓄的结尾，先别改原稿。」备选写法留在对话里。
3. 选好后说「把《回家的路》最后一段换成第二个版本，其他段落不动。」在正文里核对结果，点「撤销 AI 修改」看原版，点「重做 AI 修改」切回新版。

[周末读书会实机示例](https://github.com/ChosenEcho/try-together/blob/main/document/showcase/README.md#一起写作) · [下载 21 秒演示](https://raw.githubusercontent.com/ChosenEcho/try-together/main/document/showcase/write.mp4)　示例使用脚本模型。

[![一起写作 · 只改最后一段](https://raw.githubusercontent.com/ChosenEcho/try-together/main/document/showcase/write-edit.png)](https://github.com/ChosenEcho/try-together/blob/main/document/showcase/README.md#一起写作)

<a id="安装"></a>

## 安装与升级

[让 AI 安装](https://github.com/ChosenEcho/try-together/blob/main/document/install-ai.md)

一起写作（`dsh-writing-together`）可独立使用。本仓版本为 `0.8.5`，仅支持 DeepSeek Harness `0.4.0-rc.2` 的 Web 客户端。

### 从旧版升级

先把未完成的草稿保存成 Markdown 或 TXT 文件，备份工作区和 Harness 配置。**0.3.x 的内部草稿和撤销记录不会迁移。** 已保存的文稿可继续打开。

- 已装 `dsh-writing-together`（如 0.5.x）时，请用本版本的安装包更新。
- 仍用 `dsh-writing` 时，先停用并移除旧包，再在同一配置中安装并启用 `dsh-writing-together`。请勿同时启用两个包。

升级后完整重启 Harness，核对版本，打开一篇已保存的文稿检查正文。

## 使用方法

<a id="保存和管理文稿"></a>

### 打开、新建与保存

在右侧栏选「写作」。已有其他工具时，先点顶部「＋」。按文件名或文件夹搜索已有文稿，或点「新建文稿」直接写。

| 底栏状态 | 文稿在哪里 |
| --- | --- |
| 草稿已暂存 | 未命名稿还没有工作区文件。关闭标签后，可从文稿列表的「未保存的草稿」找回。 |
| 未保存 | 当前修改尚未写入文件。已有文件停笔约 600 毫秒后自动保存，也可手动保存。 |
| 已保存 | 当前正文已写入工作区文件。 |

首次保存点「命名并保存」或按 `Ctrl + S` / `⌘ + S`。有 Markdown 一级标题时会预填名称，取消后保留输入。新稿默认存到工作区根目录，输入「回家的路」得到 `回家的路.md`，输入「回家的路.txt」则保存为纯文本。

- 「更多 → 重命名」只改文件名，保留目录、格式和正文。撤销正文不会撤销改名。
- 「更多 → 另存副本」在原目录创建并打开同格式新稿，如 `回家的路-副本.txt`。尚未写回的输入随副本保留，原稿保留另存时的磁盘内容。想保留初稿，先另存再改。

### 文件格式与恢复

支持当前工作区内的 UTF-8 Markdown（`.md`）和纯文本（`.txt`），单篇最大 1 MiB。Markdown 默认排版，复制和引用取可见文字。要保留标记，切到「源码」。两种模式编辑同一文件。图片只显示替代文字，不加载远程图片。

同一会话只有一份待恢复草稿且磁盘版本未变时，编辑器会自动恢复并标为未保存。核对后再保存。若有多份草稿或文件已变，先比较内容，再选择恢复、另存或丢弃。

### 对照两篇稿子改

点「打开文稿」选第二篇，原稿留在原标签页。用侧栏「分栏」并排查看，然后说「参考《初稿》的车站描写，只改《投稿版》第二段，保留《初稿》。」

同名时可用完整相对路径点名，如「只改《投稿/春天.md》」。分别引用「散文/春天.md」和「投稿/春天.md」中的同一句话后，可以说「参考散文版的语气，只改投稿版这一段。」散文版保持不变。

由模型理解要求，优先按明确点名的稿件修改。说「改这段」时按唯一待改引用定位。没有点名或引用时，默认用发送消息时最后操作的文稿。目标不唯一时，模型应先确认。插件会核对文件状态，不会从聊天中判断谁是参考稿。模型可能选错文件，重要修改后请核对结果。发出后切页不会改变这次委托，关闭标签也不会取消后台任务。

### 自己改和 AI 改怎么配合

AI 读稿时可以继续输入。读写目标文件前会先同步手改，提交和同步结果时可能短暂停止输入。原文已变时，旧版本写入会被拦下，AI 需要重读后再改。

改完后，直接在编辑器里看正文。想找到刚改的地方，可以说「带我看看刚改的结尾」。对话里的「已编辑」和增删行数由 DSH 显示。

- 自己输入的文字用 `Ctrl + Z` / `⌘ + Z` 撤销。
- AI 修改按对话轮次撤销或重做，每篇最多保留 20 轮。同轮改了两篇，分别在各自的标签页撤销。切页保留历史，重启 Harness 后清空。

## 数据与隐私

- **编辑时**，正式文稿保存在工作区。浏览器本地存储按窗口暂存未同步输入，不跨设备同步。Harness 在 `dsh_writing` 存储区记录路径、版本和待恢复的草稿等信息，闲置文稿的 AI 修改历史可能写入宿主缓存。
- **发送消息时**，模型上下文可能包含当前文稿路径、选区位置和保存状态。输入框里的引用只显示简短预览，发送时会带上完整选文和来源。
- **模型调用工具时**，查询编辑器状态可返回选区摘录，读取或查找文件可返回正文或匹配片段。引用范围不能限制模型可读取的文件范围。处理敏感稿件前，请核对 Harness 的工作区权限和模型服务设置。

撤销改稿、删除文件或卸载插件都无法撤回已发给模型的内容。

## 卸载与回退

先等后台写作任务结束，保存需要保留的草稿，确认底栏显示「已保存」并备份文稿。

- **卸载**时，在 Harness 插件页停用并移除 `dsh-writing-together`，完整重启。工作区文稿仍可用普通文本编辑器打开。卸载不保证清除浏览器暂存、宿主缓存或对话记录。
- **回退**前，单独保留升级后改过的文稿，再恢复旧版插件和对应配置备份。完整重启，核对版本和正文，避免用旧备份覆盖新稿。

## 常见问题

**为什么文稿列表里找不到文件？**

检查工作区、扩展名、编码和大小。列表跳过以点开头的文件或目录以及 `node_modules`。尚未首次保存的稿件请查「未保存的草稿」。

**保存时意外中断，重开后要再保存一次吗？**

已命名稿在原路径保存时，如果文件已写入，重开会核对文稿、文件版本、完整正文和格式。核对一致后无需重复保存。若仍提示「保存结果待核对」，先检查原件和手稿，避免重复写入。如果原件也在别处改过，点「比较版本」，核对后可选「另存我的修改」，保留磁盘原件。

**提示「文件已在别处修改」，怎么保留两版？**

点「比较版本」，再选「另存我的修改」。只有确定要替换磁盘版本时才确认覆盖。写入前会再次检查文件，如果又有变化，请重新核对。

**为什么不能只撤销 AI 改过的那一句？**

一次撤销针对该稿整轮 AI 修改。独立的手改会保留。如果同一处又被改过，无法安全还原时会提示撤销不可用。可以先另存副本，再手动调整。

**引用失败怎么办？**

切回普通对话模式，在原稿中重新选中文字并点「引用」。如果原文已变，重新选取最新段落。

仍未解决？请[反馈问题](https://github.com/ChosenEcho/try-together/issues/new/choose)。请附 Harness 和插件版本、文件格式、操作步骤、底栏状态和预期结果。用示例文字复现，遮去私人路径和原稿内容。

<a id="开发与验证"></a>

## 开发与维护

从[文档导航](https://github.com/ChosenEcho/write-together/blob/main/docs/README.md)和[开发约定](https://github.com/ChosenEcho/write-together/blob/main/AGENTS.md)开始。使用 Node.js 24，修改编辑器源码后执行 `npm run build:editor` 并核对 `bundle.js`。快速检查运行 `npm run check` 和 `npm test`。

按[测试规范](https://github.com/ChosenEcho/write-together/blob/main/docs/testing.md)准备 Python 环境，在仓库根目录运行 `npm run regression`。核对[需求覆盖](https://github.com/ChosenEcho/write-together/blob/main/docs/coverage.md)和基线差异，发布前查看[版本变更](https://github.com/ChosenEcho/write-together/blob/main/CHANGELOG.md)和[发布清单](https://github.com/ChosenEcho/write-together/blob/main/RELEASING.md)。

[MITNC-1.1（No Capture）](LICENSE) · [第三方许可](THIRD-PARTY-NOTICES.md)
