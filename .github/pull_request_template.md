## 概述 / Summary

<!-- 用一两句话说明这次改动解决了什么问题。例如：“修复 GNOME Wayland 下隐藏主窗口后再次唤回闪退的问题。”不要只写“重构了 X / 实现了 Y”。 -->

## 背景与动机 / Motivation

<!--
请说明：没有这个改动，什么会坏？谁会遇到，在什么条件下？描述动机与取舍，而不是复述 diff。
确保你能当场回答这些“为什么”的问题（见 docs/zh/AI_POLICY.md）。
-->

## 关联 Issue / Related Issues

<!-- 用 `Closes #123` 关联；没有关联 issue 可写“无”。 -->

Closes #

## 改动类型 / Type of Change

- [ ] Bug 修复 / Bug fix
- [ ] 新功能 / Feature
- [ ] 重构或内部改进 / Refactor
- [ ] 文档 / Documentation
- [ ] CI、构建或打包 / CI, build or packaging
- [ ] 依赖或原生模块 / Dependencies or native modules

## 截图或录屏 / Screenshots

<!-- GUI 改动请附前后对比；不适用可删除本节。 -->

## 提交前自检 / Checklist

- [ ] 我实际构建并运行过改动，已运行与改动范围相关的检查（`pnpm lint`、`pnpm format:check`、`pnpm test`、`pnpm check:plugins`、`cargo fmt --all -- --check`、`cargo clippy --workspace --all-targets --all-features -- -D warnings` 等），并知道哪些平台/环境没有验证
- [ ] 未修改 `package.json` 或 `packages/plugin-api/package.json` 的版本号（版本由维护者统一提升）
- [ ] 涉及新依赖、新原生模块、跨进程契约/自定义协议或大范围改动时，已事先开 issue 讨论
- [ ] 如改动文档，已同步更新中英文版本（见 CONTRIBUTING「文档与翻译」）
- [ ] 提交信息为英文并遵循 Conventional Commits
