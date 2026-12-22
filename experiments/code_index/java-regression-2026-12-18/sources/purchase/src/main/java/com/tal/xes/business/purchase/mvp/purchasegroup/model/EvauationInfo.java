package com.tal.xes.business.purchase.mvp.purchasegroup.model;

import com.tal.xes.app.common.ktx.mvvm.nps.constant.Occasion;
import com.tal.xes.app.common.utils.ecryption.MD5Utils;

import java.io.Serializable;
import java.io.UnsupportedEncodingException;
import java.net.URLEncoder;
import java.util.HashMap;
import java.util.Map;

/**
 * Created by xmren on 2017/9/18.
 */

public class EvauationInfo implements Serializable {

    /**
     * uid : afd5e+vRLIx57ETxDqcTRt8M1Kikwh/XSoFjKaTQzWyo3y+jw50
     * code : 010
     * card : 175010118607
     * grade_id :
     * stu_id : 1ab65236030742c0a28ca10bc277f6a4
     * name : 王月1
     */

    private String uid;
    private String code;
    private String card;
    private String grade_id;
    private String stu_id;
    private String name;


    public String getUid() {
        return uid;
    }

    public void setUid(String uid) {
        this.uid = uid;
    }

    public String getCode() {
        return code;
    }

    public void setCode(String code) {
        this.code = code;
    }

    public String getCard() {
        return card;
    }

    public void setCard(String card) {
        this.card = card;
    }

    public String getGrade_id() {
        return grade_id;
    }

    public void setGrade_id(String grade_id) {
        this.grade_id = grade_id;
    }

    public String getStu_id() {
        return stu_id;
    }

    public void setStu_id(String stu_id) {
        this.stu_id = stu_id;
    }

    public String getName() {
        return name;
    }

    public void setName(String name) {
        this.name = name;
    }

    private String key;

    private String isApp = "1";

    public String getIsApp() {
        return isApp;
    }

    public String getKey() {
        StringBuilder stringBuilder = new StringBuilder();
        //c7b00b992f44b96fbe39aae0e162ae2d 测试环境
        //beabab91864ffbfac89b8527adafe5fm 正式环境
        if ("release".equals(Occasion.INSTANCE.getBuildType())) {
            stringBuilder.append("beabab91864ffbfac89b8527adafe5fm").append(this.getCode()).append(this.getCard()).append(this.getStu_id()).append(this.getGrade_id()).append("1");
        } else {
            stringBuilder.append("c7b00b992f44b96fbe39aae0e162ae2d").append(this.getCode()).append(this.getCard()).append(this.getStu_id()).append(this.getGrade_id()).append("1");
        }
        try {
            key = URLEncoder.encode(stringBuilder.toString(), "utf-8");
        } catch (UnsupportedEncodingException e) {
            e.printStackTrace();
        }
        return MD5Utils.encodeMD5(key).toString().toLowerCase();
    }

    public void setKey(String key) {

        this.key = key;
    }

    public void setIsApp(String isApp) {
        this.isApp = isApp;
    }
}
