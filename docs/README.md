# 一起写作 · 文档导航

## 使用

从[使用说明](../README.md)开始。安装旧包的用户先看[升级说明](../README.md#从旧版升级)，需要恢复旧环境时看[卸载与回退](../README.md#卸载与回退)。同名稿如何点名、引用哪一段以及何时先询问，见[当前稿与委托目标](PRD.md#当前稿与委托目标)。

## 实现

按[协作约定](../AGENTS.md)开展维护。先用[产品需求](PRD.md)确认用户应得到的结果，再按[架构设计](architecture.md)追查文稿身份、保存回执和写入保护。分栏、选区与冲突提示见[界面规范](ui-design.md)。

仓库根目录放宿主服务、客户端和编辑器源码。跨稿授权与保存恢复从[文稿服务](../service.mjs)查起。`markdown/` 负责 Markdown 编辑、排版和客户端构建。修改编辑器后用 `npm run build:editor` 重建根目录的 `bundle.js`。`locale/` 存放界面译文，`icons/` 存放插件图标。

## 验证

从[覆盖清单](coverage.md)定位根目录的回归用例，按[测试规范](testing.md)运行 `npm run regression`。`tests/product/` 和 `tests/helpers/` 提供面板及工作区夹具，`tests/regression/` 负责工程回归、[基线](../tests/regression/baseline.json)比较与安装包核验。要复验宿主交互，按[宿主场景](testing.md#本仓宿主场景)用 `tests/host/` 运行 `tests/scenarios/` 中的剧本。

## 发版

在[包清单](../package.json)核对插件版本 `version`、宿主版本 `engines.dsh` 和随包文件。按[更新记录](../CHANGELOG.md)确认本版变化，再用[发布清单](../RELEASING.md)核对候选包、回归报告和标签。
