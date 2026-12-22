package com.tal.xes.app.common.ktx.utils;

import android.app.Application;

public class XesCommonUtil {
    private Application application;

    private static XesCommonUtil single = null;

    private XesCommonUtil() {
    }

    public static XesCommonUtil getInstance() {
        if (single == null) {
            single = new XesCommonUtil();
        }
        return single;
    }


    public Application getApplicationInstance(){
        return application;
    }

    public void setApplication(Application application){
        this.application = application;
    }


}
