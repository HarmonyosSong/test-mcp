---
name: transfer-course-list
kind: symptom
symptom: 转班页看不到已报的课程
aliases:
  - 转班课程
  - 转班页空白
  - 转班找不到原班
  - 转班列表
  - 转班不展示课程
  - 转班页面不展示课程
  - 转班没有已报课程
  - 没有可转班的课程
  - 转班看不到课
domains: [order, learning]
applies_to: [harmony, ios, android]
authority: auto
updated_at: 2026-12-15
---

# 转班页看不到已报的课程

先确认缺的是原班列表还是选新班时的候选。对齐账号、时间、端与分页，核对业务状态、原始列表、解析结果和渲染数量。HTTP 成功、响应字节数或另一端正常，都无法单独证明这一端拿到哪些课程。

按 [[transfer-course-list-sources]] 核对当前构建的实现与现场记录。
