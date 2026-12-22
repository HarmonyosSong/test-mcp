package com.tal.xes.business.ucenter.utils;

import android.annotation.SuppressLint;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.tal.xes.app.common.utils.GsonUtil;

import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

public class LocalCache {

    /**
     * 默认缓存容量
     */
    private static final int DEFAULT_SIZE = 1000;

    /**
     * 状态存储数据
     */
    private static final Map<String, Object> statuData;

    /**
     * stuid存储数据
     */
    private static final Map<String, Object> stuidData;

    //存储json

    private static String json = "";

    //初始化
    static {
        statuData = new ConcurrentHashMap<>(DEFAULT_SIZE);
        stuidData = new ConcurrentHashMap<>(DEFAULT_SIZE);
    }

    /**
     * 增加缓存 默认有效时长
     *
     * @param key
     * @param value
     */
    @SuppressLint("CheckResult")
    public static void put(String key, Object value, String CacheKey) {
        try {
            if (Constants.ACCOUNT_MANAGER_STATUS.equals(CacheKey)) {
                Map<String, String> cacheMap = get(CacheKey);
                if (cacheMap != null) {
                    statuData.putAll(cacheMap);
                }
                statuData.put(CacheKey + key, value);
                json = GsonUtil.gson().toJson(statuData);
                //不能放在异步中，否则存储状态会错乱
                AppCacheUtil.put(CacheKey, json);
//                Observable.just("put").observeOn(Schedulers.newThread()).subscribeOn(Schedulers.newThread()).subscribe(s -> {
//
//                        }
//                );
            } else if (Constants.ACCOUNT_MANAGER_CHECKED_STUDENTID.equals(CacheKey)) {
                Map<String, String> cacheMap = get(CacheKey);
                if (cacheMap != null) {
                    stuidData.putAll(cacheMap);
                }
                stuidData.put(CacheKey + key, value);
                json = GsonUtil.gson().toJson(stuidData);
                AppCacheUtil.put(CacheKey, json);
            }
        } catch (Exception e) {

        }
    }

    /**
     * 获取缓存
     * <p>
     * 每次put之前，先获取本地map，将本地map数据遍历之后添加到新map中
     *
     * @return
     */
    public static Map<String, String> get(String CacheKey) {
        try {
            String json = AppCacheUtil.getString(CacheKey);
            JsonObject jsonObject = new JsonParser().parse(json).getAsJsonObject();
            HashMap<String, String> map = GsonUtil.toMap(jsonObject);
            return map;
        } catch (Exception e) {

        }
        return null;
    }

    /**
     * 获取缓存中的值
     *
     * @param key
     * @return
     */
    public static Object get(String key, String CacheKey) {
        try {
            String json = AppCacheUtil.getString(CacheKey);
            JsonObject jsonObject = new JsonParser().parse(json).getAsJsonObject();
            HashMap<String, String> map = GsonUtil.toMap(jsonObject);
            return map.get(CacheKey + key);
        } catch (Exception e) {

        }
        return null;
    }

    /**
     * 获取当前缓存大小
     *
     * @return
     */
    public static int statuSize() {
        if (statuData == null) {
            return 0;
        }
        return statuData.size();
    }

    /**
     * 获取当前缓存大小
     *
     * @return
     */
    public static int stuidSize() {
        if (stuidData == null) {
            return 0;
        }
        return stuidData.size();
    }

    /**
     * 删除缓存
     *
     * @param key
     */
    public static void removeStatu(String key) {
        if (statuData != null) {
            statuData.remove(key);
        }
    }

    /**
     * 删除缓存
     *
     * @param key
     */
    public static void removeStuid(String key) {
        if (stuidData != null) {
            stuidData.remove(key);
        }
    }

    /**
     * 清空所有缓存
     */
    public static void clear() {
        if (stuidSize() > 0) {
            stuidData.clear();
        }
        if (statuSize() > 0) {
            statuData.clear();
        }
    }

}
