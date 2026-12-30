# DSH 0.4.1-alpha.1 候选验证

本工作树用于提前适配。正式支持范围在新 RC 发布后单独确认。

## 默认智能体模式

隔离 Web 优先使用 DSH 默认预设 `ptc`，由 `run_code` 内的 `tools.writing_editor`、`tools.read`、`tools.edit` 等执行原操作。每一步都要核对内部工具结果和文稿状态。编辑器失败后即使程序捕获错误或没有输出，也不得在同一程序或同一轮继续建稿代写。对照传统模式时使用 `--preset standard`。

## 发送时的目标

Alpha 移除了 `pendingSubmissions`。输入框的 `phase` 仍能描述发送状态，却无法给出请求编号。客户端在 `ctx.sessions.binding(sessionId)?.session` 的公开方法 `beginSubmission` 被调用时记录窗口、活动文稿 ID、空白状态和版本。每次调用独立保存目标，收到该次 `onAccept` 后按句柄的 `requestId` 登记一次。失败或放弃的发送没有确认，重试重新记录。

仅包装当前实例。保留原生接收者、返回值、异常和 `abandon`，不读取正文、附件与宿主私有字段。会话实例换代时移除旧观察器，已失效的层只转发原生调用。没有独立的宿主提交订阅接口，升级时需复验。工具按点名目标、唯一改写引用来源、发送时活动稿的顺序判断。歧义时要求确认，不用执行时焦点猜测。

## 文件写入

新建、命名、保存、另存和改名通过 `ctx.fs.writeText(file, text, {createMode: 0o644, expected}, signal, policy)` 写入。`expected` 沿用独占创建或按版本替换。只读拒绝、同名、版本冲突及回执未确认时沿用原有失败和恢复流程。

工程用例、隔离 Web 和桌面端的结果分别记录，详见[测试规范](testing.md)。
