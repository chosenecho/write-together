# 一起写作 · 第五阶段验收记录

> 历史验收记录。下文的版本、命令和结果仅适用于当时的候选包。当前验证入口见[测试规范](testing.md)。

日期：2026-12-20 · 候选版本：`dsh-writing@0.3.11`

## 工程检查

| 检查项 | 结果 | 证据 |
| --- | --- | --- |
| `npm run check` | PASS | `dsh-writing@0.3.11` |
| `npm test` | PASS | 147/147 |
| `npm run build:editor` | PASS | 构建前后 `bundle.js` SHA-256 均为 `4E92826AE09805B54027DC84078528B2A0372E4F45249354C92715BFBE17D5C3` |
| `npm pack --json --ignore-scripts` | PASS | 仅含白名单文件，无依赖、缓存、凭据或工作区文件 |

## 宿主脚本回归

模型为本地模拟模型，不能代替真实模型验收。

| 宿主 | 结果 | 证据 |
| --- | --- | --- |
| DSH Web `0.3.0-rc.4` | PASS | 7 个工程场景和 3 个 WR 剧本共 10/10，`%TEMP%\writing-web-u2dybu9v` |
| DSH Web `0.3.0-rc.3` | PASS | 10/10。首轮三个场景因并行测试争用 `18980` 端口未启动，释放端口后串行重跑通过，不记作产品失败 |

rc.3 的后续证据位于 `%TEMP%\writing-web-0wg94tzq`、`%TEMP%\writing-web-mtntlcf7` 和 `%TEMP%\writing-web-klpqi5ym`。

## Web 真实模型验收

DSH Web `0.3.0-rc.4`，插件 `dsh-writing@0.3.11`，隔离 profile，真实模型为本地 Magpie 提供的 `openkodo/deepseek-v4.1-flash-1214`。

| 场景 | 结果 | 证据目录 |
| --- | --- | --- |
| WR-01 起稿与展示 | PASS | `%TEMP%\write-real-web-93678060ca3d4d8782856c83c42afaa7` |
| WR-02 引用第二处、讨论后写回 | PASS | `%TEMP%\write-root-wr02-4c7dc13e` |
| WR-03 读取后手改、自动重读并撤销 | PASS | `%TEMP%\write-root-wr03-3e2b082b` |
| WR-04 同轮修改一次撤销，再对话重做 | PASS | `%TEMP%\write-root-wr04-f10dbea7` |
| WR-05 多稿、另存副本、收起并重开 | PASS | `%TEMP%\write-root-wr05-ea4c151d` |

WR-03 使用只转发原始请求和响应的本地代理控制时序。代理在真实模型读取成功后、下一模型请求前暂停。测试执行者随后在编辑器中把“下雨”改为“下雪”并修改结尾，再放行代理。模型完成重读和润色后，撤销恢复到手改后的原文。代理没有修改模型输出、工具结果或产品逻辑。

## 桌面端验收

DSH Desktop `0.3.0-rc.4`，隔离 profile 安装 `dsh-writing@0.3.11`。记录位于 `%TEMP%\write-desktop-evidence-fdf9f52e914b47a49c340be059a7c7f1\desktop-acceptance.txt`。

| 项目 | 结果 | 说明 |
| --- | --- | --- |
| 打包、隔离安装、插件加载和写作入口 | PASS | 使用 `dsh plugin --profile desktop add` |
| 中文正文编辑、保存、`Ctrl+S` | PASS | 界面显示正文，保存后显示“已保存”且保存按钮禁用 |
| 物理中文输入法组词 | PASS | 实际输入 `n`、`i`、`h` 时出现候选窗，空格提交“你好”；组词期间未保存原始拼音 |
| 关闭后重开 | PASS | 关闭并重新打开写作标签后，已保存内容保留 |
| 关闭时草稿恢复 | PASS | 外部修改磁盘文件并继续在编辑器输入后，自动保存未覆盖磁盘；强制重启后保留磁盘正文，并允许恢复本地草稿 |
| `Ctrl+Shift+Z` | PASS | 撤销和重做手改均恢复到预期正文 |
| 桌面端真实模型场景 | N/A | 本轮真实模型验收在 Web 完成 |

工程回归、Web 核心验收和 Desktop 交互验收均已通过。
