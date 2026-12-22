package com.xes.cloudlearning.login.utils

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.pm.PackageManager
import androidx.core.content.ContextCompat
import com.tal.xes.app.permission.*
import com.xes.login.R


/**
 * 申请权限
 */
object RequestPermissionUtils {


    @JvmOverloads
    fun requestScanCamera(activity: Activity, grantedCallback: XesPermissionGrantedCallback? = null, deniedCallback: XesPermissionDeniedCallback? = null, isShowDeniedToast: Boolean = true, isGoSetting: Boolean = true) {
        XesPermission.requestPermission(activity,
            PermissionBean(Manifest.permission.CAMERA,
                activity.resources.getString(R.string.login_permission_permission_camera), String.format(activity.resources.getString(
                    R.string.login_permission_to_apply_for),
                    activity.resources.getString(R.string.login_permission_permission_camera)),
                activity.resources.getString(R.string.login_permission_camera_scan)), grantedCallback, deniedCallback, isShowDeniedToast, isGoSetting)
    }

    /**
     * 判断是否已授权
     */
    fun isPermissionGranted(context: Context, permission: String): Boolean {
        return ContextCompat.checkSelfPermission(
            context,
            permission
        ) == PackageManager.PERMISSION_GRANTED
    }

}