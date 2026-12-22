package com.xes.jazhanghui.activity.common.http;

import com.tal.xes.app.common.ktx.utils.LatLngEncryptUtil;
import com.tal.xes.app.common.utils.PreferenceUtil;
import com.tal.xes.app.common.utils.ecryption.MD5Utils;
import com.tal.xes.app.talaccsdk.utils.TokenUtil;
import com.xes.business.util.PrefKey;
import com.xes.jazhanghui.activity.app.Constants;

import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Map;

/**
 * Created by xmren on 2017/8/19.
 * 请求参数的工具类
 */

public class RequestParamUtils {

    public static void main(String args[]) {
        UserBean userBean = new UserBean();
        userBean.setUserName("xmren");
        userBean.setAge("12");
        System.out.println(userBean.getSign());

        Map<String, String> postParams = new HashMap<>();
        postParams.put("userName", "xmren");
        postParams.put("age", "12");
        Map<String, String> combineParamsMap = getCombineParamsMap(postParams);
        System.out.println(combineParamsMap);
    }


    /**
     * post map 需要调用该方法将公共的参数进行组合
     *
     * @param params
     * @return
     */
    public static Map<String, String> getCombineParamsMap(Map<String, String> params) {
        Map<String, String> combineParams = new HashMap<>();
        combineParams.putAll(buildCommonParamsMap());
        combineParams.putAll(params);
        generateSignIno(combineParams);
        return combineParams;
    }

    public static void generateSignIno(Map<String, String> combineParams) {
        List<String> keyList = new ArrayList<>();
        Iterator<String> iterator = combineParams.keySet().iterator();
        while (iterator.hasNext()) {
            String key = iterator.next();
            keyList.add(key);
        }
        Collections.sort(keyList);
        StringBuilder buffer = new StringBuilder();
        for (int i = 0; i < keyList.size(); i++) {
            buffer.append("&").append(keyList.get(i)).append("=").append(combineParams.get(keyList.get(i)));
        }
        combineParams.put(Constants.COMMON_REQUEST_SIGN, MD5Utils.encodeMD5(buffer.toString()));
    }

    public static Map<String, String> buildCommonParamsMap() {
        Map<String, String> queryParamsMap = new HashMap<>();
        queryParamsMap.put(Constants.COMMON_REQUEST_CLIENT_TYPE, String.valueOf(Constants.CLIENT_TYPE_ANDROID));
        queryParamsMap.put(Constants.COMMON_REQUEST_CLIENT_VERSION, "1.0");
//        queryParamsMap.put(Constants.COMMON_REQUEST_CLIENT_VERSION, XesAPP.getInstance().getAppVersion());

        //ToDO xmren
        queryParamsMap.put(Constants.COMMON_REQUEST_LAT, LatLngEncryptUtil.INSTANCE.getLat());
        queryParamsMap.put(Constants.COMMON_REQUEST_LNG, LatLngEncryptUtil.INSTANCE.getLng());
        queryParamsMap.put(Constants.COMMON_REQUEST_TOKEN, TokenUtil.getToken());
        return queryParamsMap;
    }


    static class UserBean extends CommonRequestParam {
        private String userName;

        public String getAge() {
            return age;
        }

        public void setAge(String age) {
            this.age = age;
        }

        private String age;


        public String getUserName() {
            return userName;
        }

        public void setUserName(String userName) {
            this.userName = userName;
        }
    }

}
