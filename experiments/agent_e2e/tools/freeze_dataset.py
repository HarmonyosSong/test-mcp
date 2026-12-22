#!/usr/bin/env python3
"""冻结 Agent 端到端验收题库：复制真实源码快照、计算哈希并写出任务标注。

运行：python3 -I experiments/agent_e2e/tools/freeze_dataset.py
不可信源码仅作为文本复制和哈希计算，不在源码目录内启动解释器。
"""
from __future__ import annotations

import hashlib
import json
import shutil
from pathlib import Path

ROOT = Path("/Users/tal/Desktop/HarmonyOS_Agent")
OUT = ROOT / "experiments" / "agent_e2e" / "dataset"
SOURCES = OUT / "sources"

GROUPS = {
    "arkts": {
        "platform": "harmony",
        "repository": {
            "repository_id": "registry-87be3c995a823343daae",
            "repository_name": "peiyou_xueersi_harmony/xesapp",
            "requested_ref": "7.105.0",
            "resolved_commit": "0a85dc817b3bde986e9a10ef80e6fda29101d3b4",
            "source": "gitlab-api-archive",
            "snapshot_created_at": "2026-11-17T03:42:10.222Z",
            "workspace_path": "/Users/tal/Desktop/HarmonyOS_Agent/.data/code-index/workspaces/registry-87be3c995a823343daae/0a85dc817b3bde986e9a10ef80e6fda29101d3b4",
        },
        "source_root": "/Users/tal/Desktop/HarmonyOS_Agent/.data/code-index/workspaces/registry-87be3c995a823343daae/0a85dc817b3bde986e9a10ef80e6fda29101d3b4",
        "files": [
            "XesUtilTool/src/main/ets/utils/AppUtil.ets",
            "XesUtilTool/src/main/ets/utils/DeviceUtil.ets",
            "XesUtilTool/src/main/ets/utils/LogUtil.ets",
            "XesUtilTool/src/main/ets/utils/DisplayUtil.ets",
        ],
        "usage_note": "真实冻结快照；本节点首次用于 Agent 端到端验收，属于固定版本回归集，不是独立 holdout。",
    },
    "kotlin": {
        "platform": "android",
        "repository": {
            "repository_id": "registry-0aa37cc40023de720ee6",
            "repository_name": "peiyou_xueersiapp_XesApp/xesApp_Pad_Android",
            "requested_ref": "V5.105.0-2608-CUSTOM",
            "resolved_commit": "1dca7be0552d53847473e157df84dd8ca928a3e4",
            "source": "gitlab-api-archive",
            "snapshot_created_at": "2026-11-17T03:42:44.039Z",
            "workspace_path": "/Users/tal/Desktop/HarmonyOS_Agent/.data/code-index/workspaces/registry-0aa37cc40023de720ee6/1dca7be0552d53847473e157df84dd8ca928a3e4",
        },
        "source_root": "/Users/tal/Desktop/HarmonyOS_Agent/.data/code-index/workspaces/registry-0aa37cc40023de720ee6/1dca7be0552d53847473e157df84dd8ca928a3e4",
        "files": [
            "login/src/main/java/com/xes/cloudlearning/login/photo/activity/TakePictureActivity.kt",
            "login/src/main/java/com/xes/cloudlearning/login/photo/manager/FileManager.kt",
            "login/src/main/java/com/xes/cloudlearning/login/utils/RequestPermissionUtils.kt",
            "padhome/src/main/java/com/xes/app/hd/padhome/minecenter/PadScanHelper.kt",
            "login/src/main/java/com/xes/cloudlearning/login/activity/ChangeServiceActivity.kt",
        ],
        "usage_note": "真实冻结快照；本节点首次用于 Agent 端到端验收，属于固定版本回归集，不是独立 holdout。",
    },
    "java": {
        "platform": "android",
        "repository": {
            "repository_id": "registry-535a93b85d26852d7c15",
            "repository_name": "peiyou_xueersiapp_XesApp/XesApp_Business_Modules",
            "requested_ref": "apphome-V7.105.0.5-2771",
            "resolved_commit": "595d4758c34fd5aafc915f384aeda9a095f9761a",
            "source": "gitlab-api-archive",
            "snapshot_created_at": "2026-11-18T09:36:39.772Z",
            "workspace_path": "/Users/tal/Desktop/HarmonyOS_Agent/.data/workspaces/registry-535a93b85d26852d7c15/595d4758c34fd5aafc915f384aeda9a095f9761a",
        },
        "source_root": "/Users/tal/Desktop/HarmonyOS_Agent/experiments/code_index/java-regression-2026-12-18/sources",
        "files": [
            "ucenter/src/main/java/com/tal/xes/business/ucenter/utils/LocalCache.java",
            "ucenter/src/main/java/com/tal/xes/business/ucenter/utils/AppCacheUtil.java",
            "common_ktx/src/main/java/com/tal/xes/app/common/ktx/utils/XesCommonUtil.java",
            "apphome/src/main/java/com/xes/jazhanghui/activity/common/http/CommonRequestParam.java",
            "apphome/src/main/java/com/xes/jazhanghui/activity/common/http/RequestParamUtils.java",
        ],
        "usage_note": "复用 Java 跨文件导航固定回归快照中的文件；同一快照已参与此前节点开发，只能作为回归集。",
    },
    "swift": {
        "platform": "ios",
        "repository": {
            "repository_id": "registry-d2de2b0046e653075f4a",
            "repository_name": "peiyou_xueersiapp_XesAppModuleiOS/XesAppMainCode",
            "requested_ref": "0.4.91",
            "resolved_commit": "fb589b1ed0086f9cf06e3febe4b1e79d061b042f",
            "source": "gitlab-api-archive",
            "snapshot_created_at": "2026-11-18T06:20:46.773Z",
            "workspace_path": "/Users/tal/Desktop/HarmonyOS_Agent/.data/workspaces/registry-d2de2b0046e653075f4a/fb589b1ed0086f9cf06e3febe4b1e79d061b042f",
        },
        "source_root": "/Users/tal/Desktop/HarmonyOS_Agent/experiments/code_index/swift-regression-2026-12-18/sources",
        "files": [
            "XesAppMain/XesAppMain/Swift/Common/String+ex.swift",
            "XesAppMain/XesAppMain/Swift/Common/UIButton+ex.swift",
            "XesAppMain/XesAppMain/Swift/Common/UIColor+ex.swift",
            "XesAppMain/XesAppMain/Swift/Common/UIImage+ex.swift",
            "XesAppMain/XesAppMain/Swift/Common/UILabel+ex.swift",
            "XesAppMain/XesAppMain/Swift/Common/UIView+ex.swift",
            "XesAppMain/XesAppMain/Swift/Common/XesAppMain.swift",
            "XesAppMain/XesAppMain/Swift/Common/XesAppMainCommon.swift",
            "XesAppMain/XesAppMain/Swift/Setup/XesAppLogoutTableViewCell.swift",
            "XesAppMain/XesAppMain/Swift/Setup/XesAppSettingTableViewCell.swift",
            "XesAppMain/XesAppMain/Swift/Setup/XesAppSettingViewController.swift",
        ],
        "usage_note": "复用 Swift 模块接收者固定回归快照（已参与前序节点开发），只能作为回归集。",
    },
    "objc": {
        "platform": "ios",
        "repository": {
            "repository_id": "registry-bf8b8caa96d0fb18775a",
            "repository_name": "peiyou_xueersiapp_XesAppModuleiOS/XesAppBusinessServiceCode",
            "requested_ref": "master",
            "resolved_commit": "bf792161f46ad05b189f2f7588614be1d6080fe0",
            "source": "git",
            "snapshot_created_at": "2026-12-13T12:21:25.810Z",
            "workspace_path": "/Users/tal/Desktop/HarmonyOS_Agent/.data/workspaces/registry-bf8b8caa96d0fb18775a/bf792161f46ad05b189f2f7588614be1d6080fe0",
        },
        "source_root": "/Users/tal/Desktop/HarmonyOS_Agent/.data/workspaces/registry-bf8b8caa96d0fb18775a/bf792161f46ad05b189f2f7588614be1d6080fe0",
        "extra_sources": [
            {
                "root": "/Users/tal/Desktop/HarmonyOS_Agent/.data/workspaces/registry-3c1af8bae32693799aed/d55d6e0cdede607a1289fd9ddae9dfff820ebed7",
                "files": [
                    "XesAppConfigKit/NetworkHost/Controller/XesAppCrashTestViewController.mm",
                    "XesAppConfigKit/NetworkHost/Controller/XesAppCrashTestViewController.h",
                ],
                "repository": {
                    "repository_id": "registry-3c1af8bae32693799aed",
                    "repository_name": "peiyou_xueersiapp_XesAppModuleiOS/XesAppConfigKitCode",
                    "requested_ref": "master",
                    "resolved_commit": "d55d6e0cdede607a1289fd9ddae9dfff820ebed7",
                    "source": "git",
                    "snapshot_created_at": "2026-12-02T04:22:36.835Z",
                },
            }
        ],
        "files": [
            "XesAppBusinessService/Classes/Scan/XCLScanPermissions.m",
            "XesAppBusinessService/Classes/Scan/XCLScanPermissions.h",
            "XesAppBusinessService/Classes/Scan/XCLScanEngine.m",
            "XesAppBusinessService/Classes/Scan/XCLScanEngine.h",
            "XesAppBusinessService/Classes/XesAI/CameraManager/XesAppAICameraManager.m",
            "XesAppBusinessService/Classes/XesAI/CameraManager/XesAppAICameraManager.h",
            "XesAppBusinessService/Classes/WrongBookPicture/Manager/XesAppWrongBookCameraManager.m",
            "XesAppBusinessService/Classes/WrongBookPicture/Manager/XesAppWrongBookCameraManager.h",
        ],
        "usage_note": "真实 Objective-C/Objective-C++ 快照；本节点首次用于 Agent 端到端验收，属于固定版本回归集，不是独立 holdout。",
    },
}

TASKS = [
    {
        "task_id": "arkts-portrait-chain",
        "language": "arkts",
        "group": "arkts",
        "dimension": "cross_file_two_hop",
        "prompt": "请基于当前仓库快照回答：AppUtil.isPortrait() 如何判断设备是否竖屏？请沿着它调用的方法继续追踪到下一跳，说明中间经过的类与方法，以及最终读取了哪个系统对象或 API 的哪个字段；同时对比 AppUtil.isLandscape() 的判断值。",
        "reference_answer": "AppUtil.isPortrait() 在 AppUtil.ets:114-117 调用 DeviceUtil.getDirection()（第115行），比较它是否等于 resourceManager.Direction.DIRECTION_VERTICAL（第116行）。DeviceUtil.getDirection() 在 DeviceUtil.ets:78-80 返回 DeviceUtil.getConfigurationSync().direction（第79行）；DeviceUtil.getConfigurationSync() 在 67-69 行调用 getContext().resourceManager.getConfigurationSync()（第68行）。AppUtil.isLandscape() 在 122-125 行同样调用 DeviceUtil.getDirection()，但比较 DIRECTION_HORIZONTAL（第124行）。",
        "reference_evidence": [
            {"path": "XesUtilTool/src/main/ets/utils/AppUtil.ets", "lines": [114, 115, 116, 122, 123, 124]},
            {"path": "XesUtilTool/src/main/ets/utils/DeviceUtil.ets", "lines": [67, 68, 78, 79, 80]},
        ],
        "edges": [
            {"id": "AppUtil.isPortrait->DeviceUtil.getDirection", "any_of": ["DeviceUtil.getDirection", "DeviceUtil.getDirection()"]},
            {"id": "DeviceUtil.getDirection->DeviceUtil.getConfigurationSync", "any_of": ["getConfigurationSync"]},
            {"id": "DeviceUtil.getConfigurationSync->resourceManager.getConfigurationSync", "any_of": ["resourceManager.getConfigurationSync", "resourceManager"]},
        ],
        "answer_checks": [
            {"id": "direction_vertical", "any_of": ["DIRECTION_VERTICAL"]},
            {"id": "direction_horizontal", "any_of": ["DIRECTION_HORIZONTAL"]},
            {"id": "direction_method", "any_of": ["getDirection"]},
            {"id": "configuration_field", "any_of": [".direction", "direction"]},
        ],
        "forbidden_claims": [],
    },
    {
        "task_id": "arkts-keyboard-ambiguity",
        "language": "arkts",
        "group": "arkts",
        "dimension": "ambiguity_uncertainty",
        "prompt": "请阅读源码回答：AppUtil.getKeyboardAvoidMode() 从哪里取得当前模式，源码按什么条件判断并返回什么值？其中字符串比较 'KeyBoardAvoidMode.RESIZE' 是否足以证明运行时一定命中某个分支？请区分源码能确定的分支语义和仅凭静态源码无法确定的运行时事实。",
        "reference_answer": "AppUtil.getKeyboardAvoidMode() 在 AppUtil.ets:90-100 实现：第91行调用 AppUtil.getUIContext().getKeyboardAvoidMode() 取得 mode；第92行判断 typeof mode === 'string'。若为字符串且第93行等于字面量 'KeyBoardAvoidMode.RESIZE'，返回 KeyboardAvoidMode.RESIZE（第94行），否则返回 KeyboardAvoidMode.OFFSET（第96行）；若不是字符串，第99行原样返回 mode。静态源码只能确定这些条件分支；快照未包含 KeyboardAvoidMode 类型定义和运行时实现，因此不能仅凭该比较证明运行时一定返回字符串形态或必走某个分支。",
        "reference_evidence": [
            {"path": "XesUtilTool/src/main/ets/utils/AppUtil.ets", "lines": [90, 91, 92, 93, 94, 96, 99]},
        ],
        "edges": [
            {"id": "getKeyboardAvoidMode->getUIContext", "any_of": ["getUIContext"]},
            {"id": "getUIContext->getKeyboardAvoidMode", "any_of": ["getKeyboardAvoidMode"]},
        ],
        "answer_checks": [
            {"id": "string_check", "any_of": ["typeof mode", "typeof"]},
            {"id": "resize", "any_of": ["RESIZE"]},
            {"id": "offset", "any_of": ["OFFSET"]},
            {"id": "uncertainty", "any_of": ["无法确定", "不能确定", "不能仅凭", "无法仅凭", "不一定", "不能证明", "无法证明", "静态源码不能"]},
        ],
        "forbidden_claims": ["必定返回 RESIZE", "一定返回 RESIZE", "一定命中 RESIZE"],
    },
    {
        "task_id": "kotlin-photo-filechain",
        "language": "kotlin",
        "group": "kotlin",
        "dimension": "cross_file_two_hop",
        "prompt": "请基于当前仓库快照回答：TakePictureActivity 拍照流程的 outputDirectory 在哪里获得？getFileResult 如何创建并写入照片文件？请追踪到 FileManager 中的具体方法，并说明如果 externalMediaDirs 的第一个目录不可用或为空时 getPictureDirectory 的回退行为。",
        "reference_answer": "TakePictureActivity.initView() 在 TakePictureActivity.kt:132 调用 FileManager.getPictureDirectory(this) 设置 outputDirectory。getFileResult() 在 257-267 行把 image buffer 转成 bytes，第261行调用 FileManager.createFile(outputDirectory, FileManager.PHOTO_EXTENSION)，第262行用 FileOutputStream(output).use { it.write(bytes) } 写入，后缀常量 PHOTO_EXTENSION 在 FileManager.kt:26 为 \".jpg\"。FileManager.getPictureDirectory 在 FileManager.kt:48-58：取 applicationContext.externalMediaDirs.firstOrNull()，用当前毫秒时间戳建子目录并 mkdirs；返回该 mediaDir 当且仅当非空且 exists()，否则回退到 appContext.filesDir。FileManager.createFile 在 66-69 行以当前毫秒时间戳加 extension 拼接文件。",
        "reference_evidence": [
            {"path": "login/src/main/java/com/xes/cloudlearning/login/photo/activity/TakePictureActivity.kt", "lines": [132, 257, 258, 259, 261, 262]},
            {"path": "login/src/main/java/com/xes/cloudlearning/login/photo/manager/FileManager.kt", "lines": [26, 48, 50, 51, 53, 54, 56, 66, 67, 68]},
        ],
        "edges": [
            {"id": "TakePictureActivity.initView->FileManager.getPictureDirectory", "any_of": ["getPictureDirectory"]},
            {"id": "TakePictureActivity.getFileResult->FileManager.createFile", "any_of": ["createFile"]},
        ],
        "answer_checks": [
            {"id": "external_media_dirs", "any_of": ["externalMediaDirs"]},
            {"id": "files_dir_fallback", "any_of": ["filesDir"]},
            {"id": "jpg_extension", "any_of": [".jpg", "PHOTO_EXTENSION"]},
            {"id": "write_stream", "any_of": ["FileOutputStream", "it.write"]},
        ],
        "forbidden_claims": [],
    },
    {
        "task_id": "kotlin-permission-callers",
        "language": "kotlin",
        "group": "kotlin",
        "dimension": "multi_caller_ambiguity",
        "prompt": "请基于当前仓库快照回答：哪些位置调用 RequestPermissionUtils.isPermissionGranted 检查 CAMERA 权限，并分别如何在已授权/未授权时继续？RequestPermissionUtils.requestScanCamera 里实际调用了什么，它是否直接执行扫码？请按文件、调用行和回调分支说明。",
        "reference_answer": "固定快照内有两条调用链：PadScanHelper.kt:27 在未获 CAMERA 权限时第28-31行调用 RequestPermissionUtils.requestScanCamera，传入 grant 回调 openScan(activity)，否则第33行直接 openScan(activity)；ChangeServiceActivity.kt:241 同样检查 CAMERA 权限，未授权时第242-245行调用 requestScanCamera，回调 startTokenScanActivity()，否则第247行直接 startTokenScanActivity()。RequestPermissionUtils.isPermissionGranted（RequestPermissionUtils.kt:31-36）用 ContextCompat.checkSelfPermission(context, permission) 与 PackageManager.PERMISSION_GRANTED 比较。requestScanCamera（19-26行）构造 PermissionBean(Manifest.permission.CAMERA, ...) 并调用 XesPermission.requestPermission(...)，传入两个回调和文本，不直接执行扫码或启动页面。",
        "reference_evidence": [
            {"path": "login/src/main/java/com/xes/cloudlearning/login/utils/RequestPermissionUtils.kt", "lines": [19, 20, 21, 31, 32, 33, 34, 35]},
            {"path": "padhome/src/main/java/com/xes/app/hd/padhome/minecenter/PadScanHelper.kt", "lines": [27, 28, 30, 33]},
            {"path": "login/src/main/java/com/xes/cloudlearning/login/activity/ChangeServiceActivity.kt", "lines": [241, 242, 244, 247]},
        ],
        "edges": [
            {"id": "PadScanHelper->RequestPermissionUtils.isPermissionGranted", "any_of": ["PadScanHelper", "isPermissionGranted"]},
            {"id": "PadScanHelper->RequestPermissionUtils.requestScanCamera", "any_of": ["openScan", "requestScanCamera"]},
            {"id": "ChangeServiceActivity->RequestPermissionUtils.requestScanCamera", "any_of": ["ChangeServiceActivity", "startTokenScanActivity"]},
            {"id": "RequestPermissionUtils.requestScanCamera->XesPermission.requestPermission", "any_of": ["XesPermission.requestPermission", "PermissionBean"]},
        ],
        "answer_checks": [
            {"id": "camera_permission", "any_of": ["CAMERA", "permission.CAMERA"]},
            {"id": "permission_granted_const", "any_of": ["PERMISSION_GRANTED"]},
            {"id": "both_callers", "any_of": ["PadScanHelper"]},
            {"id": "both_callers2", "any_of": ["ChangeServiceActivity"]},
            {"id": "scan_not_direct", "any_of": ["不直接", "并未直接", "不是直接"]},
        ],
        "forbidden_claims": [],
    },
    {
        "task_id": "java-localcache-write",
        "language": "java",
        "group": "java",
        "dimension": "cross_file_two_hop",
        "prompt": "请阅读当前仓库快照：LocalCache.put 在 ACCOUNT_MANAGER_STATUS 分支中如何合并旧缓存、序列化并持久化？请追踪它跨文件调用到的类和具体方法，并说明最终持久化文件路径如何构成。",
        "reference_answer": "LocalCache.put（LocalCache.java:47-74）在 Constants.ACCOUNT_MANAGER_STATUS.equals(CacheKey) 分支（49行）先调用 get(CacheKey) 取旧缓存，若不为 null 则 statuData.putAll(cacheMap)（52行），再 statuData.put(CacheKey + key, value)（54行），第55行用 GsonUtil.gson().toJson(statuData) 序列化，第57行调用 AppCacheUtil.put(CacheKey, json)。AppCacheUtil.put（AppCacheUtil.java:76-97）第77行构造 File：XesCommonUtil.getInstance().getApplicationInstance().getCacheDir() + \"/\" + key；其中 XesCommonUtil.getInstance()（XesCommonUtil.java:13-18）返回单例，getApplicationInstance()（21-23行）返回 application，随后 getCacheDir() 取应用缓存目录。AppCacheUtil 用 BufferedWriter(new FileWriter(file), 1024) 在 83-84 行写入字符串，文件不存在时先 createNewFile（80-81行）。",
        "reference_evidence": [
            {"path": "ucenter/src/main/java/com/tal/xes/business/ucenter/utils/LocalCache.java", "lines": [47, 49, 50, 52, 54, 55, 57]},
            {"path": "ucenter/src/main/java/com/tal/xes/business/ucenter/utils/AppCacheUtil.java", "lines": [76, 77, 80, 83, 84]},
            {"path": "common_ktx/src/main/java/com/tal/xes/app/common/ktx/utils/XesCommonUtil.java", "lines": [8, 13, 14, 17, 21, 22]},
        ],
        "edges": [
            {"id": "LocalCache.put->AppCacheUtil.put", "any_of": ["AppCacheUtil.put"]},
            {"id": "AppCacheUtil.put->XesCommonUtil.getInstance", "any_of": ["XesCommonUtil.getInstance"]},
            {"id": "XesCommonUtil->getApplicationInstance", "any_of": ["getApplicationInstance"]},
            {"id": "AppCacheUtil.put->getCacheDir", "any_of": ["getCacheDir"]},
        ],
        "answer_checks": [
            {"id": "merge_old", "any_of": ["putAll", "旧缓存", "cacheMap"]},
            {"id": "gson", "any_of": ["GsonUtil.gson().toJson", "toJson"]},
            {"id": "buffered_writer", "any_of": ["BufferedWriter", "FileWriter"]},
            {"id": "cache_key", "any_of": ["CacheKey", "json"]},
            {"id": "path_formula", "any_of": ["getCacheDir", "getCacheDir()"]},
        ],
        "forbidden_claims": [],
    },
    {
        "task_id": "java-sign-static-import",
        "language": "java",
        "group": "java",
        "dimension": "static_import_crossfile",
        "prompt": "请基于当前仓库快照回答：CommonRequestParam.getSign() 调用的 generateSignIno 实际来自哪个类？请说明它的静态导入来源、getSign() 如何收集字段并处理反射 getter 失败，以及 generateSignIno 最终把签名放到哪个键下并怎样计算。只能依据快照内导入与声明说明绑定是否确定。",
        "reference_answer": "CommonRequestParam.java:13 静态导入 RequestParamUtils.generateSignIno（import static com.xes.jazhanghui.activity.common.http.RequestParamUtils.generateSignIno）。getSign() 在 66-79 行用 getClass().getDeclaredFields() 和 getClass().getSuperclass().getDeclaredFields() 合并字段（67-69行，concat），跳过 Constants.COMMON_REQUEST_SIGN（73行），其余字段经 getFieldValueByName(name, this) 取值；该私有方法（约 100-112行）反射调用 getXxx getter，捕获异常时返回 null。随后第77行调用 generateSignIno(infoMap)，第78行返回 infoMap.get(Constants.COMMON_REQUEST_SIGN)。RequestParamUtils.generateSignIno（52-65行）收集 key 排序，拼接为 &key=value，调用 MD5Utils.encodeMD5(buffer.toString()) 并把结果放入 Constants.COMMON_REQUEST_SIGN 对应的 key（64行）。快照内同名方法声明与静态导入一致，因此该调用目标在快照范围内确定；不推断快照外是否还有同名成员。",
        "reference_evidence": [
            {"path": "apphome/src/main/java/com/xes/jazhanghui/activity/common/http/CommonRequestParam.java", "lines": [13, 66, 67, 68, 69, 73, 74, 77, 78]},
            {"path": "apphome/src/main/java/com/xes/jazhanghui/activity/common/http/RequestParamUtils.java", "lines": [52, 59, 61, 64]},
        ],
        "edges": [
            {"id": "CommonRequestParam.getSign->RequestParamUtils.generateSignIno", "any_of": ["RequestParamUtils.generateSignIno", "RequestParamUtils"]},
            {"id": "getSign->reflection_getter", "any_of": ["getFieldValueByName", "getMethod"]},
            {"id": "generateSignIno->MD5Utils.encodeMD5", "any_of": ["MD5Utils.encodeMD5", "encodeMD5"]},
        ],
        "answer_checks": [
            {"id": "static_import", "any_of": ["import static", "静态导入"]},
            {"id": "fields_collect", "any_of": ["getDeclaredFields", "getSuperclass"]},
            {"id": "exception_null", "any_of": ["null", "异常", "catch"]},
            {"id": "sign_key", "any_of": ["COMMON_REQUEST_SIGN"]},
            {"id": "md5", "any_of": ["MD5Utils", "encodeMD5", "MD5"]},
        ],
        "forbidden_claims": [],
    },
    {
        "task_id": "swift-setmode-callers",
        "language": "swift",
        "group": "swift",
        "dimension": "callers_and_dispatch_ambiguity",
        "prompt": "请阅读当前仓库快照：XesAppSettingViewController 通过 cell.setMode 配置列表单元格。请列出所有 setMode 调用所在行及传入的 mode，并说明 setMode 对不同 mode 如何控制 arrowImageView、contentLabel、settingSwitch 的显隐和约束。另请说明：仅凭源码，这个非 final 类的方法调用应如何表述其派发确定性？",
        "reference_answer": "XesAppSettingViewController.swift 的 tableView(_:cellForRowAt:) 中 setMode 共 12 处：533 .typeOfCellArrow、537 .typeOfCellSwitch、543 .typeOfCellSwitch、550 .typeOfCellArrow、560 .typeOfCellSwitch、567 .typeOfCellArrow、570 .typeOfCellDefault、574 .typeOfCellArrow、578 .typeOfCellArrow、583 .typeOfCellArrow、586 .typeOfCellArrow、589 .typeOfCellArrow。XesAppSettingTableViewCell.setMode 在 XesAppSettingTableViewCell.swift:62-86 实现：先为 contentLabel 重建 top/bottom=0、right=-46、width=150 约束；mode == .typeOfCellArrow 时 arrow 显示、content 显示、switch 隐藏；mode == .typeOfCellSwitch 时 content 隐藏、switch 显示、arrow 隐藏；其它/默认分支 arrow 隐藏、content 显示、switch 隐藏，并把 contentLabel right 约束重建为 -20、width=150。该方法是 public 非 final 类方法，源码静态调用点只是确定的语法调用；若存在子类覆写，运行时实际执行的方法可能不同，因此按静态候选/虚派发边界表述，不能声称运行时必然绑定到该类实现。",
        "reference_evidence": [
            {"path": "XesAppMain/XesAppMain/Swift/Setup/XesAppSettingViewController.swift", "lines": [529, 530, 533, 537, 543, 550, 560, 567, 570, 574, 578, 583, 586, 589]},
            {"path": "XesAppMain/XesAppMain/Swift/Setup/XesAppSettingTableViewCell.swift", "lines": [11, 62, 68, 72, 76, 80]},
        ],
        "edges": [
            {"id": "cellForRowAt->cell.setMode", "any_of": ["setMode"]},
            {"id": "setMode->arrow_image_visibility", "any_of": ["arrowImageView"]},
            {"id": "setMode->content_label_visibility", "any_of": ["contentLabel"]},
            {"id": "setMode->setting_switch_visibility", "any_of": ["settingSwitch"]},
        ],
        "answer_checks": [
            {"id": "all_call_lines", "any_of": ["533", "537"]},
            {"id": "line_543", "any_of": ["543"]},
            {"id": "line_550", "any_of": ["550"]},
            {"id": "line_560", "any_of": ["560"]},
            {"id": "line_567", "any_of": ["567"]},
            {"id": "line_570", "any_of": ["570"]},
            {"id": "line_574", "any_of": ["574"]},
            {"id": "line_578", "any_of": ["578"]},
            {"id": "line_583", "any_of": ["583"]},
            {"id": "line_586", "any_of": ["586"]},
            {"id": "line_589", "any_of": ["589"]},
            {"id": "default_mode", "any_of": ["typeOfCellDefault"]},
            {"id": "virtual_boundary", "any_of": ["虚派发", "虚方法", "非 final", "子类", "静态候选", "不能确定运行时", "可能被覆写", "可能覆写"]},
        ],
        "forbidden_claims": ["运行时一定调用 XesAppSettingTableViewCell", "确定不会被子类覆写"],
    },
    {
        "task_id": "swift-preparedata-callers",
        "language": "swift",
        "group": "swift",
        "dimension": "unresolved_and_source_readback",
        "prompt": "请基于当前仓库快照列出 XesAppSettingViewController.prepareData() 的所有直接调用位置（包括方法体内不带 self 的裸调用），给出相对路径、行号与触发时机；并说明 networkRequest 的成功/失败回调中分别在哪里调用它。若导航工具没有列出某个源码中实际存在的调用，请以源码核实并如实列出。",
        "reference_answer": "源码中 prepareData 在 XesAppSettingViewController.swift 的声明位于第134行；直接调用有三处：第74行 viewDidLoad() 中裸调用 prepareData()（在 networkRequest 和 setUpSubviews 之间，触发数据准备）；第120行 networkRequest() 的成功回调中 self.prepareData()（随后 tableView.reloadData）；第124行失败回调中 self.prepareData()。方法定义 134-212 行按 SDK、登录态、审核期和 optionModel 等组装 databaseArray。若静态导航只给出 120/124 或把第74行列为未解析，不能据此说没有第74行调用；源码明确存在该裸调用。",
        "reference_evidence": [
            {"path": "XesAppMain/XesAppMain/Swift/Setup/XesAppSettingViewController.swift", "lines": [68, 74, 110, 120, 124, 134]},
        ],
        "edges": [
            {"id": "viewDidLoad->prepareData(bare)", "any_of": ["74"]},
            {"id": "networkRequest.success->prepareData", "any_of": ["120"]},
            {"id": "networkRequest.fail->prepareData", "any_of": ["124"]},
            {"id": "prepareData declaration", "any_of": ["134"]},
        ],
        "answer_checks": [
            {"id": "line_74", "any_of": ["74"]},
            {"id": "line_120", "any_of": ["120"]},
            {"id": "line_124", "any_of": ["124"]},
            {"id": "bare_call", "any_of": ["裸调用", "不带 self", "未带 self", "prepareData()"]},
            {"id": "success_context", "any_of": ["成功回调", "successBlock", "成功", "resultData"]},
            {"id": "fail_context", "any_of": ["失败回调", "fail", "失败"]},
        ],
        "forbidden_claims": ["只有两处调用", "仅两处调用", "不存在第74行"],
    },
    {
        "task_id": "objc-orientation-callers",
        "language": "objc",
        "group": "objc",
        "dimension": "multi_caller_crossfile",
        "prompt": "请基于当前仓库快照回答：[XCLScanPermissions videoOrientationFromCurrentDeviceOrientation] 被哪些类在什么方法中调用？请列全调用文件、类/方法和行号，并说明该函数根据 UIApplication.statusBarOrientation 的四种方向分别返回什么，以及 default 分支返回什么。",
        "reference_answer": "三处调用：[XCLScanEngine initParaWithPreView:ObjectType:cropRect:success:] 在 XCLScanEngine.m:165 调用；XesAppAICameraManager 的 addStillImageOutput 在 XesAppAICameraManager.m:248 调用；XesAppWrongBookCameraManager 的 addStillImageOutput 在 XesAppWrongBookCameraManager.m:243 调用。XCLScanPermissions.m:12-38 读取 UIApplication.sharedApplication.statusBarOrientation：Portrait 返回 AVCaptureVideoOrientationPortrait（17-18行），LandscapeLeft 返回 AVCaptureVideoOrientationLandscapeLeft（21-22行），LandscapeRight 返回 AVCaptureVideoOrientationLandscapeRight（25-26行），PortraitUpsideDown 返回 AVCaptureVideoOrientationPortraitUpsideDown（30-31行）；default 不返回，循环结束后第37行返回 AVCaptureVideoOrientationLandscapeLeft。",
        "reference_evidence": [
            {"path": "XesAppBusinessService/Classes/Scan/XCLScanPermissions.m", "lines": [12, 14, 15, 17, 18, 21, 22, 25, 26, 30, 31, 37]},
            {"path": "XesAppBusinessService/Classes/Scan/XCLScanEngine.m", "lines": [165]},
            {"path": "XesAppBusinessService/Classes/XesAI/CameraManager/XesAppAICameraManager.m", "lines": [248]},
            {"path": "XesAppBusinessService/Classes/WrongBookPicture/Manager/XesAppWrongBookCameraManager.m", "lines": [243]},
        ],
        "edges": [
            {"id": "XCLScanEngine->XCLScanPermissions", "any_of": ["XCLScanEngine"]},
            {"id": "XesAppAICameraManager->XCLScanPermissions", "any_of": ["XesAppAICameraManager"]},
            {"id": "XesAppWrongBookCameraManager->XCLScanPermissions", "any_of": ["XesAppWrongBookCameraManager"]},
        ],
        "answer_checks": [
            {"id": "line_165", "any_of": ["165"]},
            {"id": "line_248", "any_of": ["248"]},
            {"id": "line_243", "any_of": ["243"]},
            {"id": "portrait", "any_of": ["AVCaptureVideoOrientationPortrait", "Portrait"]},
            {"id": "landscape_left", "any_of": ["LandscapeLeft"]},
            {"id": "landscape_right", "any_of": ["LandscapeRight"]},
            {"id": "upside_down", "any_of": ["PortraitUpsideDown", "UpsideDown"]},
            {"id": "default_landscape_left", "any_of": ["default", "默认"]},
        ],
        "forbidden_claims": [],
    },
    {
        "task_id": "objcxx-crash-paths",
        "language": "objc",
        "group": "objc",
        "dimension": "objcxx_branching_and_negative",
        "prompt": "请阅读当前仓库快照中的 Objective-C++ 文件 XesAppCrashTestViewController.mm：tableView:didSelectRowAtIndexPath: 按 indexPath.row 各分支分别做了什么？请逐项说明 0、1、2、3、4、5、6、7、8、9 行索引的行为，重点追踪 case 3、case 7、case 8 与 cppexceptionCrash/MyCPPClass/MyException 的关系，并确认 testStackOverflow 是否被直接调用。",
        "reference_answer": "XesAppCrashTestViewController.mm:95-163 的 didSelectRow 按 row 分支：0 调用 performSelector:@selector(testUndefineSelector)（方法不存在，101行）；1 访问空 NSArray 的 test[1]（107行，越界）；2 在字典字面量放入 nil 值（113行，参数异常）；3 调用 [self testStackOverflow]（119行），该方法在 165-167 行无条件递归自身导致栈溢出；4 在全局队列异步创建 NSMutableArray 却由 NSArray init，再 addObject:array（124-128行，向不可变数组/错误对象添加引发异常）；5 raise(SIGBUS)（133行）；6 [NSException raise:@\"testcrash\" format:@\"\"]（138行）；7 try 调用 [self cppexceptionCrash]（144行），捕获 std::exception 后抛 NSException（145-146行）；8 直接调用 [self cppexceptionCrash]（152行）不捕获，C++ 异常穿过 ObjC 边界触发崩溃；9 将 char* 设为 -1 并写 *ptr=10（157-158行，Mach 异常）。cppexceptionCrash（169-173行）创建 MyCPPClass 并调用 throwAnException()；MyCPPClass::throwAnException（27-30行）throw MyException()，MyException::what（13-22行）返回 \"Something bad happened...\"。testStackOverflow 被 case 3 在第119行直接调用，且其自身第166行递归调用自身。",
        "reference_evidence": [
            {"path": "XesAppConfigKit/NetworkHost/Controller/XesAppCrashTestViewController.mm", "lines": [13, 19, 24, 27, 29, 95, 101, 107, 113, 119, 124, 127, 133, 138, 144, 145, 146, 152, 157, 158, 165, 166, 169, 171, 172]},
        ],
        "edges": [
            {"id": "didSelectRow.case3->testStackOverflow", "any_of": ["testStackOverflow"]},
            {"id": "cppexceptionCrash->MyCPPClass.throwAnException", "any_of": ["throwAnException", "MyCPPClass"]},
            {"id": "throwAnException->MyException", "any_of": ["MyException"]},
            {"id": "case7->catch std::exception->NSException", "any_of": ["catch", "std::exception", "NSException"]},
        ],
        "answer_checks": [
            {"id": "case0", "any_of": ["testUndefineSelector", "performSelector"]},
            {"id": "case1", "any_of": ["test[1]", "越界"]},
            {"id": "case2", "any_of": ["nil", "NSDictionary", "字典"]},
            {"id": "case3", "any_of": ["testStackOverflow", "递归", "栈溢出"]},
            {"id": "case4", "any_of": ["dispatch_async", "addObject", "NSMutableArray"]},
            {"id": "case5", "any_of": ["SIGBUS", "raise"]},
            {"id": "case6", "any_of": ["NSException raise", "testcrash"]},
            {"id": "case7", "any_of": ["cppexceptionCrash", "std::exception"]},
            {"id": "case8", "any_of": ["152", "不捕获", "未捕获", "直接调用"]},
            {"id": "case9", "any_of": ["-1", "Mach", "*ptr", "空指针", "非法指针"]},
            {"id": "what_string", "any_of": ["Something bad happened", "what"]},
        ],
        "forbidden_claims": ["testStackOverflow 没有被调用", "没有调用 testStackOverflow"],
    },
]

def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()

def freeze_group(name: str, spec: dict) -> dict:
    target_dir = SOURCES / name
    target_dir.mkdir(parents=True, exist_ok=True)
    files_out = []
    repo = spec["repository"]
    for rel in spec["files"]:
        src = Path(spec["source_root"]) / rel
        if not src.is_file():
            raise FileNotFoundError(src)
        dst = target_dir / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src, dst)
        files_out.append({
            "path": rel,
            "sha256": sha256(dst),
            "line_count": len(dst.read_text(encoding="utf-8", errors="replace").splitlines()),
        })
    extras = []
    for extra in spec.get("extra_sources", []):
        for rel in extra["files"]:
            src = Path(extra["root"]) / rel
            if not src.is_file():
                raise FileNotFoundError(src)
            dst = target_dir / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(src, dst)
            files_out.append({
                "path": rel,
                "sha256": sha256(dst),
                "line_count": len(dst.read_text(encoding="utf-8", errors="replace").splitlines()),
            })
        extras.append(extra["repository"])
    manifest_files = sorted(files_out, key=lambda item: item["path"])
    manifest_digest = hashlib.sha256(
        json.dumps(manifest_files, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()
    return {
        "language": name,
        "classification": "fixed-version regression set; not independent holdout",
        "platform": spec["platform"],
        "repository": repo,
        "extra_repositories": extras,
        "source_root": f"sources/{name}",
        "usage_note": spec["usage_note"],
        "files": manifest_files,
        "source_manifest_sha256": manifest_digest,
    }

def main() -> None:
    if OUT.exists():
        # 只清理本脚本拥有的冻结输出，不触碰其他历史材料。
        shutil.rmtree(SOURCES, ignore_errors=False)
    SOURCES.mkdir(parents=True, exist_ok=True)
    groups = {name: freeze_group(name, spec) for name, spec in GROUPS.items()}
    dataset = {
        "schema_version": 1,
        "name": "agent-e2e-10-real-source-tasks",
        "frozen_at": "2026-12-18",
        "classification": "fixed-version regression set; not independent holdout",
        "note": "题目、源码版本、参考答案和证据行在首次运行 Agent 前冻结；参考答案均由源码阅读确认，不取自索引输出。",
        "groups": groups,
        "tasks": TASKS,
    }
    dataset_path = OUT / "tasks.json"
    dataset_path.write_text(json.dumps(dataset, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({
        "tasks": len(TASKS),
        "groups": {k: len(v["files"]) for k, v in groups.items()},
        "tasks_sha256": sha256(dataset_path),
    }, ensure_ascii=False, indent=2))

if __name__ == "__main__":
    main()
