---
name: ios-course-calendar-sources
kind: mapping
description: iOS 从应用课表同步到系统日历的代码位置
aliases:
  - XesAppLocalCalendarManager
  - xesApp_syncAllCalendar
  - requestCalendarTimetableListWithSuccess
domains: [learning]
applies_to: [ios]
authority: auto
updated_at: 2026-12-15
---

# iOS 从应用课表同步到系统日历的代码位置

- iOS CloudLearning_CourseLearn（486a52de3）在 `Study/Controller/XesAppStudyViewController.m` 查 `setSyncCalendarStatus:` 和 `xesApp_syncAllCalendar` 的调用点。
- iOS XesAppBusinessService（bf792161f）在 `Classes/Calendar/XesAppLocalCalendarManager.m` 对照 `requestCalendarTimetableListWithSuccess:`、`saveCalendarWithDate:`、`saveEvent:` 和 `searchEventIdentifierWithCurriculumId:`。

跟踪一个具体课次及其系统事件标识。点击同步和写入成功是两个独立的核对点。

以上为本地源码快照中的检索线索。组件提交与故障版本的对应关系及实际执行分支均需本轮核实。
