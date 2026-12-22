package com.tal.xes.business.ucenter.utils;

import android.content.Context;

import com.tal.xes.app.common.ktx.utils.XesCommonUtil;
import com.tal.xes.app.common.utils.XesSafeSystemUtils;
import com.tal.xes.app.common.utils.storeage.FileUtil;

import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.File;
import java.io.FileReader;
import java.io.FileWriter;
import java.io.IOException;

/**
 * Descption:
 * <p>
 * app目前的外存缓存目录：
 * Android/data/pkg/cache
 * 内部分为：
 * app  双师答疑目录
 * glide    glide图片目录
 * log  本地日志记录
 * xesim  app使用im目录
 * nimconfig       云信NimConfig
 * <p>
 * Android/data/pkg/files
 * 讲义下载
 * <p>
 * jiazhanghui/
 * imsdk内部创建
 * <p>
 * pkg/
 * imsdk 内部创建
 * Created by alex on 2018/8/3.
 * Email:changxuebo@100tal.com
 */
public class AppCacheUtil {

    public static final String ROOT_DIR = "jiazhanghui";
    public static final String IMAGE_DIR = ROOT_DIR + "/images";
    public static final String CACHE_DIR_PIC_CHAT = IMAGE_DIR + "/chat";

    /**
     * 计算缓存
     */
    public static String getCacheSize(Context context) {
        File imsdkImg = getClassGroupImageDir(context);
        File cacheDir = context.getExternalCacheDir();
        long size = FileUtil.getFolderSize(imsdkImg) + FileUtil.getFolderSize(cacheDir);
        return FileUtil.formatFileSize(context, size, FileUtil.SizeUnit.MB);
    }


    /**
     * 清除缓存
     */
    public static void clearCache(Context context) {
        File imsdkImg = getClassGroupImageDir(context);
        File cacheDir = context.getExternalCacheDir();
        if (imsdkImg != null) {
            FileUtil.deleteDir(imsdkImg.getAbsolutePath(), false);
        }
        if (cacheDir != null) {
            FileUtil.deleteDir(cacheDir.getAbsolutePath(), false);
        }
    }

    /**
     * 保存 String数据 到 缓存中
     *
     * @param key   保存的key
     * @param value 保存的String数据
     */
    public static void put(String key, String value) {
        File file = new File(XesCommonUtil.getInstance().getApplicationInstance().getCacheDir() + "/" + key);
        BufferedWriter out = null;
        try {
            if (!file.exists()) {
                file.createNewFile();
            }
            out = new BufferedWriter(new FileWriter(file), 1024);
            out.write(value);
        } catch (IOException e) {
            e.printStackTrace();
        } finally {
            if (out != null) {
                try {
                    out.flush();
                    out.close();
                } catch (IOException e) {
                    e.printStackTrace();
                }
            }
        }
    }

    /**
     * 读取 String数据
     *
     * @param key 保存的key
     * @return String 保存的String数据
     */
    public static String getString(String key) {
        File file = new File(XesCommonUtil.getInstance().getApplicationInstance().getCacheDir() + "/" + key);
        if (!file.exists()) {
            return null;
        }
        BufferedReader in = null;
        try {
            in = new BufferedReader(new FileReader(file));
            StringBuilder readString = new StringBuilder();
            String currentLine;
            while ((currentLine = in.readLine()) != null) {
                readString.append(currentLine);
            }
            return readString.toString();
        } catch (IOException e) {
            e.printStackTrace();
            return null;
        } finally {
            if (in != null) {
                try {
                    in.close();
                } catch (IOException e) {
                    e.printStackTrace();
                }
            }
        }
    }

    public static File getClassGroupImageDir(Context context) {
        File imgDir;
        if (android.os.Environment.getExternalStorageState().equals(
                android.os.Environment.MEDIA_MOUNTED)) {
            imgDir = new File(
                    XesCommonUtil.getInstance().getApplicationInstance().getExternalFilesDir("").getAbsolutePath(),
                    CACHE_DIR_PIC_CHAT);
        } else {
            imgDir = context.getDir(ROOT_DIR, 0);
        }
        if (!imgDir.exists()) {
            imgDir.mkdirs();
        }
        return imgDir;
    }

    public static String getCacheDeviceId() {
        //没有同意隐私前就返回空
        if (!XesAppInitHelper.INSTANCE.isAppSafePolicyAgreed()) return "";
        return XesSafeSystemUtils.xesAppOnlyDv(XesCommonUtil.getInstance().getApplicationInstance());
    }

    public static String getWebCacheDeviceId() {
        //没有同意隐私前就返回空
        if (!XesAppInitHelper.INSTANCE.isAppSafePolicyAgreed()) return "";
        return XesSafeSystemUtils.xesAppOnlyDv(XesCommonUtil.getInstance().getApplicationInstance(), false);
    }
}