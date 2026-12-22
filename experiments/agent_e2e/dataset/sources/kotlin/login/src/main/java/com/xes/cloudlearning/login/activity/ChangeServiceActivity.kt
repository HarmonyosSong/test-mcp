package com.xes.cloudlearning.login.activity

import android.Manifest
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.text.Editable
import android.text.TextUtils
import android.text.TextWatcher
import android.view.View
import android.widget.*
import androidx.appcompat.app.AppCompatActivity
import com.alibaba.android.arouter.launcher.ARouter
import com.tal.xes.app.common.utils.PreferenceUtil
import com.tal.xes.app.netbusiness.utils.NetUtil
import com.tal.xes.app.permission.XesPermissionGrantedCallback
import com.tal.xes.app.resource.dialog.CommonDialog
import com.tal.xes.app.scan.lib_zxing.activity.CodeUtils
import com.tal.xes.app.talaccsdk.manager.TalUserCenterManger
import com.tal.xes.app.talaccsdk.utils.TokenUtil
import com.tal.xes.app.trackersdk.collecter.TrackConfig
import com.xes.app.hd.basecommon.constant.PadPrefKey
import com.xes.app.hd.basecommon.constant.ServerUtil
import com.xes.app.hd.basecommon.constant.XESHDConfig
import com.xes.app.hd.basecommon.route.RouteManager
import com.xes.app.hd.basecommon.utils.LoginBusinessTrack
import com.xes.app.hd.basecommon.utils.ToastUtil
import com.xes.business.model.ChangeServers
import com.xes.cloudlearning.login.utils.RequestPermissionUtils
import com.xes.login.R
import kotlin.system.exitProcess

class ChangeServiceActivity : AppCompatActivity() {

    companion object {
        private const val REQUEST_SCAN_TOKEN = 0x2101
        private const val CAPTURE_ACTIVITY =
            "com.tal.xes.app.scan.lib_zxing.activity.CaptureActivity"
    }

    private var leftBack: ImageView? = null
    private var spinner: Spinner? = null
    private var saveBtn: TextView? = null
    private var loginUser: CheckBox? = null
    private var tokenEditText: EditText? = null
    private var tokenClearBtn: ImageView? = null
    private var tokenScanBtn: TextView? = null
    private var trackEncrypt: CheckBox? = null
    private var sslOff: CheckBox? = null
    private var sslOn: CheckBox? = null
    private var interfaceEncryptOff: CheckBox? = null
    private var currentEvoir: String? = null
    private var currentH5Env: String? = null
    private var currentCloudEnvoir: Int? = null

    private lateinit var h5EditText: EditText
    private lateinit var h5Btn: TextView


    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.login_activity_change_service)
        initView()
    }


    fun initView() {
        initViewId()

        //环境view初始化
        val listSpinner: ArrayList<String> = ArrayList()
        listSpinner.let {
            if (XESHDConfig.isXueJiaYunHD) {

                listSpinner.add("https://gamma-xesapi.vdyoo.com/")
                listSpinner.add("https://grayscale-xesapi.vdyoo.com/")
                listSpinner.add("https://xesapi.vdyoo.com/")
            } else {

                listSpinner.add("https://gamma-xesapi.speiyou.com/")
                listSpinner.add("https://grayscale-xesapi.speiyou.com/")
                listSpinner.add("https://xesapi.speiyou.com/")
            }
        }
        val adapterForSpinner: ArrayAdapter<String> =
            ArrayAdapter(this, android.R.layout.simple_spinner_dropdown_item, listSpinner)
        spinner?.adapter = adapterForSpinner

        if (!TextUtils.isEmpty(XESHDConfig.XES_APP_BASE_URL)) {
            kotlin.run outside@{
                listSpinner.forEach {
                    if (it == XESHDConfig.XES_APP_BASE_URL) {
                        spinner?.setSelection(listSpinner.indexOf(it))
                        return@outside
                    } else {
                        spinner?.setSelection(0)
                    }
                }
            }
        }

        //sll view按钮初始化
        if (PreferenceUtil.getStr(PadPrefKey.SSL_OPEN_SWITCH) == "true") {
            sslOn?.isChecked = true
            sslOff?.isChecked = false
        } else {
            sslOn?.isChecked = false
            sslOff?.isChecked = true
        }

        setOnListener()
    }

    private fun initViewId() {
        spinner = findViewById(R.id.environmentSpi)
        loginUser = findViewById(R.id.loginUser)
        tokenEditText = findViewById(R.id.tokenEditText)
        tokenClearBtn = findViewById(R.id.tokenClearBtn)
        tokenScanBtn = findViewById(R.id.tokenScanBtn)
        trackEncrypt = findViewById(R.id.trackEncrypt)
        sslOff = findViewById(R.id.sslOff)
        sslOn = findViewById(R.id.sslOn)
        interfaceEncryptOff = findViewById(R.id.interfaceEncryptOff)
        leftBack = findViewById(R.id.common_iv_left_back)
        saveBtn = findViewById(R.id.saveBtn)
        h5EditText = findViewById(R.id.h5EditText)
        h5Btn = findViewById(R.id.h5Btn)
    }

    private fun setOnListener() {


        //切换测试环境
        spinner?.onItemSelectedListener = object : AdapterView.OnItemSelectedListener {
            override fun onItemSelected(
                parent: AdapterView<*>?,
                view: View,
                position: Int,
                id: Long
            ) {
                currentEvoir = spinner?.selectedItem.toString()
                currentH5Env = getCurrentH5Env(position)
                currentCloudEnvoir = position + 1
            }

            override fun onNothingSelected(parent: AdapterView<*>?) {}
        }


        //埋点报文不加密
        trackEncrypt?.let {
            it.isChecked = TrackConfig.IS_ENCRYPT

            it.setOnCheckedChangeListener(CompoundButton.OnCheckedChangeListener { _, isCheck ->
                if (isCheck) {
                    it.isChecked = true
                    PreferenceUtil.put(PadPrefKey.TRACK_ENCRYPT_SWITCH, true)
                } else {
                    it.isChecked = false
                    PreferenceUtil.put(PadPrefKey.TRACK_ENCRYPT_SWITCH, false)
                }
            })
        }


        //ssl 按钮开关
        sslOn?.setOnCheckedChangeListener { _, isCheck ->
            if (isCheck) {
                sslOff?.isChecked = !isCheck
                PreferenceUtil.put(PadPrefKey.SSL_OPEN_SWITCH, "true")
                PreferenceUtil.put(PadPrefKey.SSL_ONOFF_LOCAL, true)
            }
        }


        sslOff?.setOnCheckedChangeListener { _, isCheck ->
            if (isCheck) {
                sslOn?.isChecked = !isCheck
                PreferenceUtil.put(PadPrefKey.SSL_OPEN_SWITCH, "false")
                PreferenceUtil.put(PadPrefKey.SSL_ONOFF_LOCAL, false)
            }
        }
        interfaceEncryptOff!!.isChecked = !NetUtil.getIsEncrypt()
        //所有接口不加密
        interfaceEncryptOff?.setOnCheckedChangeListener { _, isCheck ->
            if (isCheck) {
                PreferenceUtil.put("local_interface_encrypt", false)
            } else {
                PreferenceUtil.put("local_interface_encrypt", true)
            }
        }


        //保存按钮
        saveBtn?.setOnClickListener {
            save()
        }

        leftBack?.setOnClickListener {
            finish()
        }

        h5Btn.setOnClickListener {
            if (h5EditText.text.toString().isNotEmpty()) {
                if(h5EditText.text.toString().contains("talxesapp://CloudLearning/VoiceEvaluationPage")){
                    ARouter.getInstance()
                        .build("/englishVue/EngLibraryH5Activity")
                        .withString("voice_url", h5EditText.text.toString()).navigation()
                    return@setOnClickListener;
                }
                RouteManager.build("/pad/h5/PadWebViewActivity")
                    .withString("url", h5EditText.text.toString())
                    .navigation(this)
                finish()
            }
        }

        tokenScanBtn?.setOnClickListener {
            requestCameraAndScanToken()
        }

        tokenClearBtn?.setOnClickListener {
            tokenEditText?.setText("")
        }
        tokenEditText?.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
            override fun afterTextChanged(s: Editable?) {
                updateTokenClearVisible()
            }
        })
        updateTokenClearVisible()
    }

    private fun updateTokenClearVisible() {
        val hasText = !tokenEditText?.text.isNullOrEmpty()
        tokenClearBtn?.visibility = if (hasText) View.VISIBLE else View.GONE
    }

    private fun requestCameraAndScanToken() {
        if (!RequestPermissionUtils.isPermissionGranted(this, Manifest.permission.CAMERA)) {
            RequestPermissionUtils.requestScanCamera(
                this,
                XesPermissionGrantedCallback { startTokenScanActivity() }
            )
        } else {
            startTokenScanActivity()
        }
    }

    private fun startTokenScanActivity() {
        try {
            val intent = Intent().apply {
                setClassName(packageName, CAPTURE_ACTIVITY)
            }
            startActivityForResult(intent, REQUEST_SCAN_TOKEN)
        } catch (e: Exception) {
            ToastUtil.showToastShort(this, "未找到扫码组件，请确认已集成扫一扫模块")
        }
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != REQUEST_SCAN_TOKEN || resultCode != RESULT_OK || data == null) {
            return
        }
        val extras = data.extras ?: return
        val resultType = extras.getInt(CodeUtils.RESULT_TYPE, 0)
        val result = extras.getString(CodeUtils.RESULT_STRING)
        if (resultType == CodeUtils.RESULT_SUCCESS && !result.isNullOrEmpty()) {
            tokenEditText?.setText(result.trim())
            tokenEditText?.setSelection(tokenEditText?.text?.length ?: 0)
            updateTokenClearVisible()
            ToastUtil.showToastShort(this, "已填入扫码内容")
        } else {
            ToastUtil.showToastShort(this, "扫码失败，请重试")
        }
    }

    private fun getCurrentH5Env(position: Int): String? {
        return when (position) {
            0 -> {
                XESHDConfig.EnvSimulation.H5_BASE_URL
            }

            1 -> {
                XESHDConfig.EnvProductionTest.H5_BASE_URL
            }

            2 -> {
                XESHDConfig.EnvRelease.H5_BASE_URL
            }

            else -> XESHDConfig.EnvRelease.H5_BASE_URL
        }
    }

    private fun save() {

        val token = tokenEditText?.text.toString()

        if (!loginUser!!.isChecked) {
            if (TextUtils.isEmpty(token)) {
                clearData()
                changeEvr()
            } else {
                val dialog = CommonDialog(this)
                dialog.title = "温馨提示"
                dialog.setContent("检测到您当前有填写用户token，但是未勾选“已登录用户”，如果您执意如此，我们将不能为您切换到您想要的用户身份，仍继续保留您当前的游客身份")
                dialog.setNegativeButton("返回勾选") {
                }
                dialog.setPositiveButton("执意如此") {
                    clearData()
                    changeEvr()
                }
                dialog.show()
            }
        } else {
            if (TextUtils.isEmpty(token)) {
                val dialog = CommonDialog(this)
                dialog.title = "温馨提示"
                dialog.setContent("检测到您当前已勾选“已登录用户”，但未填写用户token，\n如果您执意如此，我们将不能为您切换到您想要的用户身份，\n仍继续保留您当前的游客身份")
                dialog.setNegativeButton("返回填写") {

                }
                dialog.setPositiveButton("执意如此") {
                    clearData()
                    changeEvr()
                }
                dialog.show()
            } else {
                PreferenceUtil.put(PadPrefKey.STUDENT_ID, "a")
                PreferenceUtil.put(PadPrefKey.IS_TOKEN_LOGIN, 1)
                LoginBusinessTrack.logOutTrack("切换环境, 无token,需要退登; 调用集团sdk执行退登操作")
                TalUserCenterManger.getInstance().talAccSessionApi.logout(0)
                PreferenceUtil.put(PadPrefKey.PAD_LOGIN_STATUS, 0)
                TokenUtil.setToken(false,token)
                changeEvr()
            }
        }

    }


    private fun changeEvr() {
        ToastUtil.showMessage(this, "稍等，马上就好，别急~~~", Toast.LENGTH_LONG)
        if (!currentEvoir.isNullOrEmpty()) {
            val changeServers = ChangeServers("", currentEvoir)
            ServerUtil.setCurrentServers(changeServers)
        }
        if (!currentH5Env.isNullOrEmpty()) {
            val h5ChangeServers = ChangeServers("", currentH5Env)
            ServerUtil.setCurrentH5Servers(h5ChangeServers)
        }

        PreferenceUtil.put(PadPrefKey.XES_CHANGE_SERVER_FLAG_HD, currentCloudEnvoir)

        Handler(this.mainLooper).postDelayed({
            val intent = Intent(this, SplashActivity::class.java)
            intent.flags = Intent.FLAG_ACTIVITY_CLEAR_TASK or Intent.FLAG_ACTIVITY_NEW_TASK
            startActivity(intent)
            this.finish()
            exitProcess(0)
        }, 3000)
    }

    private fun clearData() {
        PreferenceUtil.clearKey(PadPrefKey.STUDENT_ID)
//        PreferenceUtil.clearKey(PadPrefKey.TOKEN)
//        PreferenceUtil.clearKey(PadPrefKey.GUEST_TOKEN)
        PreferenceUtil.put(PadPrefKey.GUEST_IS_LOGIN, false)
        PreferenceUtil.put(PadPrefKey.IS_TOKEN_LOGIN, 0)
    }

}


