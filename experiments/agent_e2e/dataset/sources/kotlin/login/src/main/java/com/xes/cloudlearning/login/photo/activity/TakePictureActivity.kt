package com.xes.cloudlearning.login.photo.activity

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.ImageFormat
import android.graphics.SurfaceTexture
import android.hardware.camera2.CameraAccessException
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CaptureRequest
import android.hardware.camera2.CaptureResult
import android.hardware.camera2.TotalCaptureResult
import android.hardware.display.DisplayManager
import android.media.Image
import android.media.ImageReader
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.provider.MediaStore
import android.util.Log
import android.view.Display
import android.view.Surface
import android.view.TextureView
import android.view.View
import android.view.Window
import android.view.WindowManager
import androidx.databinding.DataBindingUtil
import com.alibaba.android.arouter.facade.annotation.Route
import com.tal.xes.app.common.utils.ScreenUtil
import com.tal.xes.app.trackersdk.TrackAgent
import com.tal.xes.app.trackersdk.collecter.event.EventType
import com.xes.app.hd.basecommon.base.BaseActivity
import com.xes.cloudlearning.login.photo.CameraUtils
import com.xes.cloudlearning.login.photo.manager.FileManager
import com.xes.login.R
import com.xes.login.databinding.LoginBcActivityTakePictureBinding
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.TimeoutException
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlin.coroutines.suspendCoroutine


/**
 * @Author Shichangying
 * @Date 2024/09/05
 * @Describe
 */
@Route(path = "/pad/login/TakePictureActivity")
class TakePictureActivity: BaseActivity() {

    private var baseUrl: String? = ""
    private var pictureConfig: String? = ""

    private lateinit var binding: LoginBcActivityTakePictureBinding

    companion object {
        private val TAG = TakePictureActivity::class.java.simpleName
    }

    //图片存储路径
    private lateinit var outputDirectory: File

    private val mainLooperHandler = Handler(Looper.getMainLooper())

    private val cameraThread = HandlerThread("MyCameraThread").apply { start() }

    private val cameraHandler = Handler(cameraThread.looper)

    private val imageReaderThread = HandlerThread("imageReaderThread").apply { start() }

    private val imageReaderHandler = Handler(imageReaderThread.looper)

    private var cameraID = "0"

    private var isFlashOn = false

    private val cameraManager: CameraManager by lazy {
        applicationContext.getSystemService(Context.CAMERA_SERVICE) as CameraManager
    }

    private val displayManager: DisplayManager by lazy {
        applicationContext.getSystemService(DISPLAY_SERVICE) as DisplayManager
    }

    private var cameraDevice: CameraDevice? = null
    private var cameraSession: CameraCaptureSession? = null

    private var surface: Surface? = null

    private var displayRotation = 0

    private var imageReader: ImageReader? = null

    private var captureRequestBuilder: CaptureRequest.Builder? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.requestFeature(Window.FEATURE_NO_TITLE)
        window.setFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN, WindowManager.LayoutParams.FLAG_FULLSCREEN)
        window.navigationBarColor = Color.TRANSPARENT
        window.decorView.systemUiVisibility =
            View.SYSTEM_UI_FLAG_HIDE_NAVIGATION or View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY or View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION or View.SYSTEM_UI_FLAG_LAYOUT_STABLE or View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN or View.SYSTEM_UI_FLAG_FULLSCREEN
        binding = DataBindingUtil.setContentView(this, R.layout.login_bc_activity_take_picture)

        initView()
        initListener()
    }

    override fun onResume() {
        super.onResume()
        TrackAgent.getInstance().track(EventType.EVENTTYPE_VIEW,"view_AtaJj4XP", "013_4679", "", null)
    }

    private fun initView() {

        baseUrl = intent.getStringExtra("baseUrl")
        pictureConfig = intent.getStringExtra("pictureConfig")
        Log.e("=====-==-==", "baseUrl======" + baseUrl)
        outputDirectory = FileManager.getPictureDirectory(this)
    }

    private fun initListener() {
        binding.btnTakePicture.setOnClickListener { button ->
            TrackAgent.getInstance().track(EventType.EVENTTYPE_CLICK,"click_3dwhjvYo", "013_4679", "", null)
            button.isEnabled = false
            CoroutineScope(Dispatchers.IO).launch {
                takePhoto().use { image ->
                    val output = getFileResult(image)
                    CoroutineScope(Dispatchers.Main).launch {
                        binding.btnTakePicture.isEnabled = true
                        val intent = Intent(this@TakePictureActivity, PhotoViewActivity::class.java)
                        intent.putExtra("path", output.absolutePath)
                        intent.putExtra("baseUrl", baseUrl)
                        intent.putExtra("pictureConfig", pictureConfig)
                        startActivityForResult(intent, FileManager.CAMERA_TO_PICTURE_REQUEST_CODE)
                    }
                }
            }
        }
        binding.btnBackPressed.setOnClickListener {
            finish()
        }
        binding.btnGallerySelect.setOnClickListener {
            TrackAgent.getInstance().track(EventType.EVENTTYPE_CLICK,"click_CIwhl1pm", "013_4679", "", null)
            opAlbum(FileManager.OPEN_GALLERY_REQUEST_CODE)
        }

        binding.btnOpenLight.setOnClickListener {
            if (!isFlashSupported()) {
                return@setOnClickListener
            }
            isFlashOn = !isFlashOn
            if (isFlashOn) {
                binding.btnOpenLight.setImageResource(R.drawable.bg_icon_take_picture_flush)
            } else {
                binding.btnOpenLight.setImageResource(R.drawable.bg_icon_take_picture_flush_off)
            }
        }
    }

    /**
     * 判断是否支持闪光灯
     */
    private fun isFlashSupported() : Boolean {
        return packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_FLASH)
    }

    /**
     * 打开闪光灯
     */
    private fun turnOnFlashLight() {
        if (cameraDevice != null) {
            try {
                captureRequestBuilder?.set(CaptureRequest.FLASH_MODE, CaptureRequest.FLASH_MODE_TORCH)
                captureRequestBuilder?.build()
                    ?.let { cameraSession?.setRepeatingRequest(it, null, null) }
            } catch (e: CameraAccessException) {

            }
        }
    }

    /**
     * 拍照
     */
    private suspend fun takePhoto(): Image = suspendCoroutine { coroutine ->

        while (imageReader?.acquireNextImage() != null){

        }
        if (isFlashOn) {
            turnOnFlashLight()
        }

        val imageQueue = ArrayBlockingQueue<Image>(FileManager.IMAGE_BUFFER_SIZE)
        imageReader?.setOnImageAvailableListener({
            val image = it.acquireLatestImage()
            imageQueue.add(image)
        }, imageReaderHandler)

        val captureRequest = cameraDevice?.createCaptureRequest(
            CameraDevice.TEMPLATE_STILL_CAPTURE).apply { imageReader?.surface?.let { this?.addTarget(it) } }

        captureRequest?.build()?.let { cameraSession?.capture(it, object :
            CameraCaptureSession.CaptureCallback(){
            override fun onCaptureCompleted(
                session: CameraCaptureSession,
                request: CaptureRequest,
                result: TotalCaptureResult
            ) {
                super.onCaptureCompleted(session, request, result)
                val resultTimestamp = result.get(CaptureResult.SENSOR_TIMESTAMP)
                Log.d(TAG, "Capture result received: $resultTimestamp")

                val exc = TimeoutException("Image dequeuing took too long")
                val timeoutRunnable = Runnable { coroutine.resumeWithException(exc) }
                imageReaderHandler.postDelayed(timeoutRunnable, FileManager.IMAGE_CAPTURE_TIMEOUT_MILLIS)

                CoroutineScope(Dispatchers.IO).launch {
                    while (true) {

                        val image = imageQueue.take()
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q &&
                            image.format != ImageFormat.DEPTH_JPEG &&
                            image.timestamp != resultTimestamp) continue

                        imageReaderHandler.removeCallbacks(timeoutRunnable)
                        imageReader?.setOnImageAvailableListener(null, null)

                        while (imageQueue.size > 0) {
                            imageQueue.take().close()
                        }

                        coroutine.resume(image)
                    }
                }
            }
        }, cameraHandler) }
    }

    /**
     * 读取照片文件转为File
     */
    private suspend fun getFileResult(image: Image): File = suspendCoroutine { cont ->
        val buffer = image.planes[0].buffer
        val bytes = ByteArray(buffer.remaining()).apply { buffer.get(this) }
        try {
            val output = FileManager.createFile(outputDirectory, FileManager.PHOTO_EXTENSION)
            FileOutputStream(output).use { it.write(bytes) }
            cont.resume(output)
        } catch (exc: IOException) {
            Log.e(TAG, "Unable to write JPEG image to file", exc)
            cont.resumeWithException(exc)
        }
    }

    override fun onStart() {
        super.onStart()
        openCamera()
    }

    private fun getFirstPhoto() {
        val imagePath = FileManager.getFirstPhoto(this@TakePictureActivity);
        if(imagePath == "") return
        CoroutineScope(Dispatchers.IO).launch {
            val buffer = imagePath.let { FileManager.loadInputBuffer(it) }
            val bitmap = buffer.let { FileManager.decodeBitmap(it, 0, buffer.size) }
            binding.btnGallerySelect.post {
//                Glide.with(this@TakePictureActivity).load(bitmap).into(binding.btnGallerySelect)
            }
        }
    }

    private fun opAlbum(openCode: Int){
        val intent = Intent(Intent.ACTION_PICK, null);
        intent.setDataAndType(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, "image/*");
        startActivityForResult(intent, openCode);
    }

    /**
     * 打开相机预览
     */
    @SuppressLint("MissingPermission")
    private fun openCamera() = CoroutineScope(Dispatchers.Main).launch {
        cameraManager.openCamera(cameraID, cameraStateCallback, cameraHandler)
    }

    private val cameraStateCallback = object : CameraDevice.StateCallback() {
        override fun onOpened(camera: CameraDevice) {
            cameraDevice = camera
            captureRequestBuilder = cameraDevice?.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW)
            FileManager.PHOTO_WIDTH = ScreenUtil.getScreenWidth(this@TakePictureActivity)
            FileManager.PHOTO_HEIGHT = ScreenUtil.getScreenHeight(this@TakePictureActivity)
            imageReader = ImageReader.newInstance(FileManager.PHOTO_WIDTH, FileManager.PHOTO_HEIGHT, FileManager.IMAGE_FORMAT, FileManager.IMAGE_BUFFER_SIZE)
            try {
                mainLooperHandler.post {
                    if (binding.textureView.isAvailable) {
                        createCaptureSession()
                    }
                    binding.textureView.surfaceTextureListener = surfaceTextureListener
                }
            } catch (t: Throwable) {
                release()
                Log.e(TAG, "Failed to initialize camera.", t)
            }
        }

        override fun onDisconnected(camera: CameraDevice) {
            cameraDevice = camera
            release()
        }

        override fun onError(camera: CameraDevice, error: Int) {
            cameraDevice = camera
            Log.e(TAG, "on Error: $error")
        }
    }

    private fun createCaptureSession() {
        if (cameraDevice == null || !binding.textureView.isAvailable) return

        val targetTexture = CameraUtils.buildTargetTexture(
            binding.textureView, cameraManager.getCameraCharacteristics(cameraID),
            displayManager.getDisplay(Display.DEFAULT_DISPLAY).rotation
        )

        this.surface = Surface(targetTexture)
        try {
            cameraDevice?.createCaptureSession(
                listOf(surface, imageReader?.surface), sessionStateCallback, cameraHandler
            )
            surface?.let { captureRequestBuilder?.addTarget(it) }
        } catch (t: Throwable) {
            Log.e(TAG, "Failed to create session.", t)
        }
    }

    private val sessionStateCallback = object : CameraCaptureSession.StateCallback() {
        override fun onConfigured(cameraCaptureSession: CameraCaptureSession) {
            try {
                val captureRequest = cameraDevice?.createCaptureRequest(
                    CameraDevice.TEMPLATE_PREVIEW
                )
                captureRequest?.addTarget(surface!!)
                cameraSession = cameraCaptureSession
                cameraCaptureSession.setRepeatingRequest(
                    captureRequest?.build()!!, null, cameraHandler
                )
            } catch (t: Throwable) {
                Log.e(TAG, "Failed to open camera preview.", t)
            }
        }

        override fun onConfigureFailed(cameraCaptureSession: CameraCaptureSession) {
            Log.e(TAG, "Failed to configure camera.")
        }
    }

    private val surfaceTextureListener = object : TextureView.SurfaceTextureListener {

        override fun onSurfaceTextureAvailable(
            surface: SurfaceTexture,
            width: Int,
            height: Int
        ) {
            createCaptureSession()
        }

        override fun onSurfaceTextureSizeChanged(
            surface: SurfaceTexture,
            width: Int,
            height: Int
        ) {
            createCaptureSession()
        }
        override fun onSurfaceTextureUpdated(surface: SurfaceTexture) {}
        override fun onSurfaceTextureDestroyed(surface: SurfaceTexture): Boolean = false
    }

    override fun onStop() {
        super.onStop()
        cameraDevice?.close()
    }

    override fun onDestroy() {
        super.onDestroy()
        release()
        cameraThread.quitSafely()
        imageReaderThread.quitSafely()
    }

    private fun release() {
        try {
            surface?.let { captureRequestBuilder?.removeTarget(it) }
            surface?.release()
            cameraDevice?.close()
            imageReader?.close()
        } catch (t: Throwable) {
            Log.e(TAG, "Failed to release resources.", t)
        }
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        displayManager.registerDisplayListener(displayListener, mainLooperHandler)
    }

    override fun onDetachedFromWindow() {
        super.onDetachedFromWindow()
        displayManager.unregisterDisplayListener(displayListener)
    }

    private val displayListener = object : DisplayManager.DisplayListener {
        override fun onDisplayAdded(displayId: Int) {}
        override fun onDisplayRemoved(displayId: Int) {}
        override fun onDisplayChanged(displayId: Int) {
            val difference = displayManager.getDisplay(displayId).rotation - displayRotation
            displayRotation = displayManager.getDisplay(displayId).rotation

            if (difference == 2 || difference == -2) {
                createCaptureSession()
            }
        }
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (resultCode == RESULT_OK && requestCode == FileManager.CAMERA_TO_PICTURE_REQUEST_CODE) {
            val pictureUrl = data?.getStringExtra("pictureUrl")
            intent = intent.putExtra("pictureUrl", pictureUrl)
            setResult(RESULT_OK, intent)
            finish()
        }
        if(requestCode == FileManager.OPEN_GALLERY_REQUEST_CODE && data != null && resultCode == RESULT_OK && data.data != null){
            val imagePath = FileManager.uriToFilePath(data.data!!, this@TakePictureActivity)
            val intent = Intent(this@TakePictureActivity, PhotoViewActivity::class.java)
            intent.putExtra("path", imagePath)
            startActivityForResult(intent, FileManager.CAMERA_TO_PICTURE_REQUEST_CODE)
        }
    }
}