# Changelog

## [0.1.6] - 2026-12-24

仓库改用 MIT + NO CLAUDE 许可证。安装包带上这份许可证文本。

## [0.1.5] - 2026-12-17

改用 Regenic 内核自带的 `@regenic/connector-contract` 和 `@regenic/plugin-host`，不再把这两份打进安装包。

## [0.1.4] - 2026-12-17

已保存的 API key 可以继续保存设置。环境变量 `CURSOR_API_KEY` 不再挡住设置页。

## [0.1.3] - 2026-12-16

安装表单用下拉选择默认模型，选项与 Cursor 设置里当前模型系列对齐。

## [0.1.2] - 2026-12-15

安装包带上 `@regenic/connector-contract` 和 `@regenic/plugin-host`。市场安装不再把它们留在 peer 里，驱动可以加载。

## [0.1.1] - 2026-12-14

默认模型改为下拉选择，选项是 Cursor 当前的常用模型。

## [0.1.0] - 2026-12-10

首个独立发布版本：从 Regenic 内核拆出，通过应用市场按 npm 包安装。
