package com.xes.app.hd.padhome.minecenter

import android.Manifest
import android.app.Activity
import android.content.Context
import com.alibaba.android.arouter.launcher.ARouter
import com.xes.app.hd.basecommon.bean.UserInfo
import com.tal.xes.app.permission.XesPermissionGrantedCallback
import com.xes.cloudlearning.login.utils.RequestPermissionUtils

object PadScanHelper {
    /** Pad menu4HD 导航栏扫一扫 id（手机 ucenter 为 1003） */
    const val NAV_ID_SCAN = 1001
    const val NAV_ID_SETTING = 1002

    fun startMineScan(context: Context?) {
        val activity = context as? Activity ?: return

        if (UserInfo.getInstance().loginState == UserInfo.LOGOUT) {
            ARouter.getInstance()
                .build("/xeslogin/LoginActivity")
                .withInt("login_user_type", 1)
                .navigation(activity)
            return
        }

        if (!RequestPermissionUtils.isPermissionGranted(activity, Manifest.permission.CAMERA)) {
            RequestPermissionUtils.requestScanCamera(
                activity,
                XesPermissionGrantedCallback { openScan(activity) }
            )
        } else {
            openScan(activity)
        }
    }

    private fun openScan(activity: Activity) {
        ARouter.getInstance()
            .build("/xesscan/RichScanActivity")
            .navigation(activity)
    }
}
