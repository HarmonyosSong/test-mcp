import test from "node:test";
import assert from "node:assert/strict";

import {
  platformOfSourcePath,
  platformReferences,
  sourcePlatforms,
} from "../src/diagnosis/source-binding.js";

test("platformOfSourcePath 按客户端源码物理后缀判定平台，共享 .ts 保持未指定", () => {
  assert.equal(platformOfSourcePath("a/b/Page.ets"), "harmony");
  assert.equal(platformOfSourcePath("atc/src/main/java/Act.kt"), "android");
  assert.equal(platformOfSourcePath("purchase/src/main/java/Order.java"), "android");
  assert.equal(platformOfSourcePath("Classes/VC.m"), "ios");
  assert.equal(platformOfSourcePath("Classes/View.mm"), "ios");
  assert.equal(platformOfSourcePath("shared/util.ts"), undefined);
  assert.equal(platformOfSourcePath(undefined), undefined);
});

test("合并快照下 .kt/.m 读页归入真实端而非主绑定 harmony，platformReferences 按端分组", () => {
  const ktEntry = {
    id: "ev-kt1", kind: "source", source: "mcp:read_project_file",
    location: "atc/Act.kt:55",
    source_context: { repository_id: "repo-1", resolved_commit: "abc", path: "atc/Act.kt" },
    observation_context: { source_platforms: ["harmony"], file_platform: "android", delivered_end_line: 200 },
  };
  const mEntry = {
    id: "ev-m1", kind: "source", source: "mcp:read_project_file",
    location: "Classes/VC.m:60",
    source_context: { repository_id: "repo-1", resolved_commit: "abc", path: "Classes/VC.m" },
    observation_context: { source_platforms: ["harmony"], file_platform: "ios", delivered_end_line: 120 },
  };
  const etsEntry = {
    id: "ev-ets1", kind: "source", source: "mcp:read_project_file",
    location: "pages/P.ets:10",
    source_context: { repository_id: "repo-1", resolved_commit: "abc", path: "pages/P.ets" },
    observation_context: { source_platforms: ["harmony"], delivered_end_line: 50 },
  };
  const mounts = new Map<string, Array<{ repository_id: string; resolved_commit: string }>>([
    ["harmony", [{ repository_id: "repo-1", resolved_commit: "abc" }]],
  ]);
  assert.deepEqual(sourcePlatforms(ktEntry, mounts), ["android"]);
  assert.deepEqual(sourcePlatforms(mEntry, mounts), ["ios"]);
  assert.deepEqual(sourcePlatforms(etsEntry, mounts), ["harmony"]);

  const refs = platformReferences([ktEntry, mEntry, etsEntry], { platform: "harmony", source_repositories: [{ repository_id: "repo-1", resolved_commit: "abc", mount_path: "" }] } as never);
  assert.ok(refs.get("android")?.has("ev-kt1"));
  assert.ok(refs.get("ios")?.has("ev-m1"));
  assert.ok(refs.get("harmony")?.has("ev-ets1"));
  assert.ok(!refs.get("harmony")?.has("ev-kt1"));
});

test("不在当前 scope 挂载内的仓库条目仍返回空平台", () => {
  const foreign = {
    kind: "source", source: "mcp:read_project_file",
    source_context: { repository_id: "other-repo", resolved_commit: "zzz", path: "other/Act.kt" },
  };
  const mounts = new Map<string, Array<{ repository_id: string; resolved_commit: string }>>([
    ["harmony", [{ repository_id: "repo-1", resolved_commit: "abc" }]],
  ]);
  assert.deepEqual(sourcePlatforms(foreign, mounts), []);
});
