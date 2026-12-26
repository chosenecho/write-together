# 一起写作 · 第一阶段宿主验证

本次验证针对 Windows 上的 DSH Web 与 Desktop 0.3.0-rc.4，这是验证时本仓声明的最低版本。两个端各自启动隔离的 DSH，使用独立工作区、应用数据目录与本机脚本模型。测试包来自本仓 `npm pack`，仅在临时副本中替换前端入口并添加消息观察和文件移动测试。所有测试文稿均为合成数据。

## 已验证的行为与实现选择

| 能力 | 两端实测 | 实现选择 |
| --- | --- | --- |
| 同名稿及返回 | A/story.md 和 B/story.md 可在独立标签打开。搜索过滤、临时返回和定位已开标签有效。 | 使用 `multiple: true`、`useTabInfo()`、`tab.actions.openTab` 和 `sidebarRight.focus`。文件去重由插件处理。 |
| 标签、分栏与恢复 | 拖动后顺序改变，两个分栏可同时显示不同正文，关闭回调给出具体的标签 ID。页面刷新后两栏的内容 ID 保留，对应正文可恢复。 | 布局交给宿主，插件维护内容到文稿的绑定。此次用了浏览器会话存储，尚不能据此承诺跨进程恢复。 |
| 重命名入口 | 页面捕获到双击，但注册在标题文字上的 React 双击回调未触发。 | 「更多 → 重命名」是固定入口，不能依靠双击。保留原生拖动，不在页面全局拦截手势。 |
| 输入框 | `conversation.input.left` 可监听发送事件，正式版不显示选稿控件。`useInput` 观察到发送与排队。`insertQuote` 传入的来源和文字送达脚本模型。 | 引用正文需带有用户可辨识的来源，不能只把来源写在预览标签里。 |
| 消息身份 | 在首轮挂起时发送第二条。两条 `user/message` 有不同的 `source.rpcId`，本次来源字段为 kind、rpcId、clientTimeZone，没有窗口或标签 ID。 | 客户端必须在提交时确定文稿。还需验证发送者如何将目标可靠关联到该 ID。仅凭执行时焦点不能判定目标。 |
| 移动保护 | 已有目标保持原样，返回 `FS_NOT_OBSERVED`。过期源版本返回 `FS_STALE_VERSION`。锁住源文件后，新文件生成、原文件仍在，返回 `sourceDeleted: false` 和 `FS_IO_ERROR`。 | 同时使用源版本条件、目标独占创建和沙箱策略。按实际状态核对两端，不能把所有 `FS_NOT_OBSERVED` 都解释为重名。部分完成时不自动删文件。 |
| 文本保真 | 直接 `moveFile` 保留测试样本的 CRLF，但丢失 UTF-8 BOM。通过同次移动的首行补丁显式保留 BOM，样本逐字节一致。 | 禁止直接套用默认移动。正式实现前还需覆盖空文件、混合换行、无结尾换行和大小上限。样本成功不代表任意文件可无损改名。 |

## 第二阶段起步

后续复验将测试页接入仓库的 `openDocument`、`Manuscripts` 和 `replica`。A、B、C 三篇对应不同文稿 ID，A、C 的手动输入分别自动保存，B 的磁盘内容未变。刷新后 B、C 的文稿身份与内容保持一致。单元测试另查同轮分稿撤销、休眠、原稿恢复、过期提交与会话隔离。

以上为探针验证。后续在未经注入的打包插件上，用 `tests/host/multidoc.py` 和 `tests/host/probe_desktop.py --editor` 复验了正式编辑器，包括同名多稿、保存、恢复、免路径文件操作、按消息自动识别目标和 AI 原页起稿。两端均已从「＋ → 写作」定位原稿，再从「分栏 → 写作」选另一篇 TXT，核对两栏正文与单独保存。拖动重排仍以第一阶段探针结果为准。

## 第二至四阶段补充发现

- Web 的 `useSession(s => s.pendingSubmissions)` 暴露本窗口已获接受的消息，普通发送与排队两次的 `requestId` 都与对应后端 `user/message.source.rpcId` 一致。不能假设后端最后一条用户角色消息就是人的委托，DSH 自身的上下文提醒也使用相同事件名，且缺少此 ID。
- 宿主的 `focus` 在侧栏收起时不足以重开已有文稿。先核对展开状态，再按需展开并聚焦原标签。WR-05 两个打包回归均验证了重新展示。
- 实际模型可能对普通起稿发送 `separate: true`。发送时已选的空白稿由 Host 再核对，用户未表达另写意图时仍沿用原页。模型还可能传绝对路径，面向用户的文稿名统一转为工作区相对位置。
- 宿主原生 `apply_patch` 曾对无结束换行的文件多加一个换行。提示模型在精确替换时注意末尾换行，复测使用原生 `edit` 严格通过。该提示不能保证每次模型都做相同选择。

## 如何复验

在本仓根目录安装 [宿主测试依赖](testing.md)，执行以下命令。Desktop 脚本适用于 Windows 默认安装位置，会启动并关闭独立的测试进程，使用临时用户目录和本机调试端口。两端各自输出临时目录。只查看其中的 `result.json`，不要分发 profile、调试端口或启动日志。

```powershell
npm --prefix markdown ci --ignore-scripts
python -B tests/host/capabilities.py
python -B tests/host/probe_desktop.py
python -B tests/host/multidoc.py
python -B tests/host/probe_desktop.py --editor
python -B tests/host/run.py w08
```

前两个 Python 脚本验证宿主行为，中间两项验证两端正式编辑器，最后一项使用未经注入的打包插件回归现有切稿、重开与关闭。脚本中对双击回调和默认移动丢 BOM 的观察为兼容性记录，只有明确断言的条件参与自动通过判定。
