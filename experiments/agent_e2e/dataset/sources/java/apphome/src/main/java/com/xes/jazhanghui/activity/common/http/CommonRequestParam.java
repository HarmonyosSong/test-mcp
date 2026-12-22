package com.xes.jazhanghui.activity.common.http;


import com.xes.jazhanghui.activity.app.Constants;
import com.xes.jazhanghui.activity.common.BaseBean;

import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.Arrays;
import java.util.HashMap;
import java.util.Map;

import static com.xes.jazhanghui.activity.common.http.RequestParamUtils.generateSignIno;


/**
 * retrofit 通过 post 对象方式 需要继承自该类
 */
public class CommonRequestParam extends BaseBean {
    private String client_type;
    private String v;
    private String lat;
    private String lng;
    private String sign;
    protected String token;
    private String android_security_business_key;
    private String android_security_component;

    public String getToken() {
        return token;
    }

    public void setToken(String token) {
        this.token = token;
    }

    //        public String getV() {
//            return XesAPP.getInstance().getAppVersion();
//        }

    public String getV() {
        return "1.0";
    }

    public void setV(String v) {
        this.v = v;
    }

    public String getLat() {
        return "0";
    }

    public void setLat(String lat) {
        this.lat = lat;
    }

    public String getLng() {
        return "0";
    }

    public void setLng(String lng) {
        this.lng = lng;
    }

    //add by xmren 待测试 生成sign
    public String getSign() {
        Field[] fields = getClass().getDeclaredFields();
        Field[] declaredFields = getClass().getSuperclass().getDeclaredFields();
        Field[] fieldArr = concat(fields, declaredFields);
        Map<String, String> infoMap = new HashMap();
        for (int i = 0; i < fieldArr.length; i++) {
            String name = fieldArr[i].getName();
            if (!Constants.COMMON_REQUEST_SIGN.equals(name)) {
                infoMap.put(name, (String) getFieldValueByName(name, this));
            }
        }
        generateSignIno(infoMap);
        return infoMap.get(Constants.COMMON_REQUEST_SIGN);
    }

    public void setSign(String sign) {
        this.sign = sign;
    }

    public String getClient_type() {
        return String.valueOf(Constants.CLIENT_TYPE_ANDROID);
    }

    public void setClient_type(String client_type) {
        this.client_type = client_type;
    }

    /**
     * 根据属性名获取属性值
     */
    private Object getFieldValueByName(String fieldName, Object o) {
        try {
            String firstLetter = fieldName.substring(0, 1).toUpperCase();
            String getter = "get" + firstLetter + fieldName.substring(1);
            Method method = o.getClass().getMethod(getter, new Class[]{});
            Object value = method.invoke(o, new Object[]{});
            return value;
        } catch (Exception e) {
            return null;
        }
    }

    public static <T> T[] concat(T[] first, T[] second) {
        T[] result = Arrays.copyOf(first, first.length + second.length);
        System.arraycopy(second, 0, result, first.length, second.length);
        return result;
    }
}