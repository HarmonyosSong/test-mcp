---
name: source-binding-version-gap
kind: symptom
symptom: 绑定源码与现场版本对不上或组件源码缺失
aliases:
- 源码对照不对
- 组件代码找不到
- 绑定版本不对
- 组件未挂载
- 源码快照缺失
domains:
- shared
applies_to:
- harmony
- ios
- android
authority: auto
updated_at: 2026-12-01
description: 依据既有事实组织的候选入口，尚待真实案例验证
---

# 绑定源码与现场版本对不上或组件源码缺失

## 候选链路

- [[package-git-info-binding]]：打包记录接口的绑定口径——接口精确 commit 为准、例外清单、未录入组件按疑似废弃不挂载
- [[h5-app-source-repos]]：H5 前端仓的滚动发布口径（分支 HEAD 近似现场，无 App 版本对齐）

## 区分它们需要什么

是壳版本未登记走了近似回退，还是接口未录入按 registry/tag 近似绑定，还是组件根本不在打包记录
git 清单里被默认丢弃？记录平台/产品线/形态/版本/build 与 source_limitations 原文；先区分
「接口未录入」「活跃例外（tag 反查近似）」「疑似废弃不挂载」三种缺口再下结论。

## 注意

本入口由既有条目组织，不代表发生频率或已确认根因。候选的版本、来源与例外以引用条目为准，
须结合当前打包记录接口观测与源码快照核实；未录入不等于废弃（ahome 为例外反例），
接口方补录后口径以接口返回为准。
