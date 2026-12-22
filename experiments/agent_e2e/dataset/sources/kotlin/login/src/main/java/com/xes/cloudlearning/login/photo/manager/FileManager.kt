package com.xes.cloudlearning.login.photo.manager

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.ImageFormat
import android.graphics.Matrix
import android.net.Uri
import android.provider.MediaStore
import java.io.BufferedInputStream
import java.io.File
import kotlin.math.max

/**
 * @Author Shichangying
 * @Date 2024/09/05
 * @Describe
 */
object FileManager {

    private const val DOWNSAMPLE_SIZE: Int = 1024  // 1MP

    /** These are the magic numbers used to separate the different JPG data chunks */
    private val JPEG_DELIMITER_BYTES = arrayOf(-1, -39)

    const val PHOTO_EXTENSION = ".jpg"

    const val IMAGE_BUFFER_SIZE: Int = 1

    const val IMAGE_CAPTURE_TIMEOUT_MILLIS: Long = 5000

    var PHOTO_WIDTH = 1280
    var PHOTO_HEIGHT = 960

    const val IMAGE_FORMAT = ImageFormat.JPEG

    const val CAMERA_PERMISSION_REQUEST_CODE = 1992

    const val READ_EXTERNAL_PERMISSION_REQUEST_CODE = 1999
    const val OPEN_GALLERY_REQUEST_CODE = 1998

    const val CAMERA_TO_PICTURE_REQUEST_CODE = 1159
    const val WEB_TO_CAMERA_REQUEST_CODE = 1205

    /**
     * 图片存储的路径(文件夹)
     */
    fun getPictureDirectory(context : Context) : File {
        val appContext = context.applicationContext
        val mediaDir = appContext.externalMediaDirs.firstOrNull()?.let {
            File(it, System.currentTimeMillis().toString()).apply { mkdirs() }
        }
        return if (mediaDir != null && mediaDir.exists()) {
            mediaDir
        } else {
            appContext.filesDir
        }
    }

    /**
     * 创建文件
     * baseFolder 文件路径
     * fileName 文件名字
     * extension 文件后缀名
     */
    fun createFile(baseFolder: File, extension: String): File {
        val fileName = System.currentTimeMillis().toString()
        return File(baseFolder, fileName + extension)
    }

    private val bitmapOptions = BitmapFactory.Options().apply {
        inJustDecodeBounds = false
        // Keep Bitmaps at less than 1 MP
        if (max(outHeight, outWidth) > DOWNSAMPLE_SIZE) {
            val scaleFactorX = outWidth / DOWNSAMPLE_SIZE + 1
            val scaleFactorY = outHeight / DOWNSAMPLE_SIZE + 1
            inSampleSize = max(scaleFactorX, scaleFactorY)
        }
    }

    /**
     * ByteArray转成Bitmap
     */
    fun decodeBitmap(buffer: ByteArray, start: Int, length: Int): Bitmap {
        val bitmap = BitmapFactory.decodeByteArray(buffer, start, length, bitmapOptions)
        return Bitmap.createBitmap(
            bitmap, 0, 0, bitmap.width, bitmap.height, null, true)
    }

    /**
     * File转成ByteArray
     */
    fun loadInputBuffer(filePath: String): ByteArray {
        val inputFile = File(filePath)
        return BufferedInputStream(inputFile.inputStream()).let { stream ->
            ByteArray(stream.available()).also {
                stream.read(it)
                stream.close()
            }
        }
    }

    /**
     * Uri to filePAth
     */
    fun uriToFilePath(uri: Uri, context: Context): String{
        var path = ""
        val cursor = context.contentResolver.query(
            uri,
            null,
            null,
            null,
            null
        )
        if(cursor?.moveToFirst() == true){
            path = cursor.getString(cursor.getColumnIndex(MediaStore.Images.Media.DATA))
        }
        cursor?.close()

        return path
    }

    fun getFirstPhoto(context: Context): String {
        val projection = arrayOf(MediaStore.Images.Media.DATA )
        // DESC 前要有空格
        val sortOrder = MediaStore.Images.Media.DATE_MODIFIED + " DESC"
        var imagePath = ""

        val cursor = context.contentResolver.query(
            MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
            projection,
            null,
            null,
            sortOrder
        )

        if(cursor?.moveToFirst() == true){
            imagePath = cursor.getString(cursor.getColumnIndex(MediaStore.Images.Media.DATA))
        }

        cursor?.close()
        return imagePath
    }

    /**
     * Utility function used to find the markers indicating separation between JPEG data chunks
     */
    fun findNextJpegEndMarker(jpegBuffer: ByteArray, start: Int): Int {

        // Sanitize input arguments
        assert(start >= 0) { "Invalid start marker: $start" }
        assert(jpegBuffer.size > start) {
            "Buffer size (${jpegBuffer.size}) smaller than start marker ($start)" }

        // Perform a linear search until the delimiter is found
        for (i in start until jpegBuffer.size - 1) {
            if (jpegBuffer[i].toInt() == JPEG_DELIMITER_BYTES[0] &&
                jpegBuffer[i + 1].toInt() == JPEG_DELIMITER_BYTES[1]) {
                return i + 2
            }
        }

        // If we reach this, it means that no marker was found
        throw RuntimeException("Separator marker not found in buffer (${jpegBuffer.size})")
    }

    /**
     * Bitmap图片旋转
     * angle 旋转角度
     */
    fun rotateBitmap(source: Bitmap, angle: Float): Bitmap {
        val matrix = Matrix()
        matrix.postRotate(angle)
        return Bitmap.createBitmap(source, 0, 0, source.width, source.height, matrix, true)
    }
}