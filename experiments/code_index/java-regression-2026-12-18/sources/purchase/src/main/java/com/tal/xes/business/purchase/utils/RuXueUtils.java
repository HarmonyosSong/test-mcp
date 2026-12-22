package com.tal.xes.business.purchase.utils;

import com.tal.xes.business.purchase.mvp.purchasegroup.model.EvauationInfo;

import java.util.HashMap;
import java.util.Map;

/**
 * Created by xmren on 2018/3/15.
 */

public class RuXueUtils {
    public static Map<String, String> getParamsMap(EvauationInfo data) {
        Map<String, String> map = new HashMap<>();
        map.put("uid", data.getUid());
        map.put("name", data.getName());
        map.put("code", data.getCode());
        map.put("card", data.getCard());
        map.put("stuId", data.getStu_id());
        map.put("gradeId", data.getGrade_id());
        map.put("ifApp", data.getIsApp());
        map.put("version", "2");
        map.put("key", data.getKey());
        return map;
    }
}
