package com.tal.xes.library.live;

import android.Manifest;
import android.app.Application;
import android.content.Context;
import android.content.pm.PackageManager;
import android.os.CountDownTimer;
import androidx.core.content.ContextCompat;
import android.view.TextureView;

import com.tal.xes.app.common.utils.ListUtils;
import com.weclassroom.livecore.LiveRoomManager;
import com.weclassroom.livecore.URL;
import com.weclassroom.weiduan.BuildConfig;
import com.weclassroom.weiduan.bean.WCRCaptureMediaStatistics;
import com.weclassroom.weiduan.bean.WCRVideoFrame;
import com.weclassroom.weiduan.publisher.CommonPublisherInerf;
import com.weclassroom.weiduan.publisher.ILivePublisher;
import com.weclassroom.weiduan.publisher.PublisherFacotry;
import com.weclassroom.weiduan.publisher.PublisherLineInfo;
import com.weclassroom.weiduan.publisher.WCRBeautyOptions;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;


/**
 * Author: 刘焰宇
 * Description:
 * Date: 2020-02-12
 */
public class XesLivePushManager {

    public static String[] permissions = new String[]{Manifest.permission.CAMERA, Manifest.permission.RECORD_AUDIO};
    public static final String APP_ID = "2029";
    public static final String PROJECT_ID = "209";

    private static XesLivePushManager livePushManager = new XesLivePushManager();
    private CountDownTimer liveInfoTimer;
    private TextureView mTextureView;//预览view


    public static XesLivePushManager getInstance() {
        return livePushManager;
    }

    private ILivePublisher mLivePublisher;
    private IPushListener mPushListener;


    private long liveInfoGap = 10 * 1000L;
    private long liveInfoDuration = 10 * 60 * 1000L;
    private int liveInfoSize = 60;
    private ArrayList<Map<String, Object>> liveStatusInfos = new ArrayList<>();//暴露给上层的日志数据
    private Map<String, Object> currentStatusInfo = new HashMap<>();//当前一个10秒周里所有最终数据结果
    private Map<String, List<Integer>> liveStatusMap = new HashMap<>();//当前一个10秒周期里所有数据
    private String publisherStatus;
    private String publisherError;
    private int livePktLostRate;


    /**
     * 初始化
     *
     * @param application
     * @param isRelease
     */
    public static void init(Application application, boolean isRelease) {
        LiveRoomManager.init(application, isRelease ? URL.ENVIRONMENT_VARIABLE.ONLINE : URL.ENVIRONMENT_VARIABLE.TEST);
    }

    /**
     * 检查权限是否授权
     *
     * @param context
     * @return
     */
    public static boolean check(Context context) {
        boolean flag = true;
        for (String per : permissions) {
            if (ContextCompat.checkSelfPermission(context, per) == PackageManager.PERMISSION_DENIED) {
                flag = false;
                break;
            }
        }
        return flag;
    }

    private CommonPublisherInerf.WCRLivePublisherStatusListener wcrLivePublisherStatusListener = new CommonPublisherInerf.WCRLivePublisherStatusListener() {
        @Override
        public void publisherCreatedSuccess(ILivePublisher iLivePublisher) {
            setLivePublisher(iLivePublisher);
            setMirrorMode(CommonPublisherInerf.WCRMirrorMode.Video_Mirror_Preview_Remote);

            if (mTextureView != null) {
                startPreview(mTextureView);
            }
            if (mPushListener != null) {
                mPushListener.initSucc();
            }

        }

        @Override
        public void onCaptureVideoFrame(WCRVideoFrame wcrVideoFrame) {
            if (mPushListener != null) {
                mPushListener.onCaptureVideoFrame(wcrVideoFrame);
            }
        }

        @Override
        public void volumeLevelChange(int i) {
            addLiveStatusData("volumeLevel", i);
            if (mPushListener != null) {
                mPushListener.onVolumeLevelChange(i);
            }
        }

        @Override
        public void onPublisherStatusChanged(int i) {
            publisherStatus = "" + i;
            if (i == CommonPublisherInerf.WCRLivePublisherStatusListener.WCRLivePublisherStatusCode.PUBLISHER_STATUS_CODE_PUBLISH_SUCCESS) {
                startCollectLiveinfo();
            }
        }

        @Override
        public void onPublisherError(int i) {
            publisherError = "" + i;
        }

        @Override
        public void publisherCreatedError() {
            if (mPushListener != null) {
                mPushListener.initFail();
            }
        }

    };
    private CommonPublisherInerf.WCRPublisherStatisticsListener wcrPublisherStatisticsListener = new CommonPublisherInerf.WCRPublisherStatisticsListener() {
        @Override
        public void onCaptureStatistics(WCRCaptureMediaStatistics wcrCaptureMediaStatistics) {
            if (wcrCaptureMediaStatistics != null && wcrCaptureMediaStatistics.v != null) {
                WCRCaptureMediaStatistics.WCRCaptureStreamStatisticsResult v = wcrCaptureMediaStatistics.v;
                addLiveStatusData("pktLostCount", v.pktLostCount);
                addLiveStatusData("pktLostRate", v.pktLostRate);
                addLiveStatusData("streamNetworkQuality", v.streamNetworkQuality);
                addLiveStatusData("capFrameRate", (int) (v.capFrameRate));
                addLiveStatusData("codecFrameRate", (int) (v.codecFrameRate));
                addLiveStatusData("codecBitRate", (int) (v.codecBitRate));
                addLiveStatusData("transBitRate", (int) (v.transBitRate));
                addLiveStatusData("jitter", (int) (v.jitter));
            }
        }

        @Override
        public void onPingStreamUrl(PublisherLineInfo publisherLineInfo, int i, int i1) {
            livePktLostRate = i;
            addLiveStatusData("livePktLostRate", livePktLostRate);
        }

        @Override
        public void onPingPublicNetwork(String s, int i, int i1) {

        }
    };

    /**
     * 配置Player参数
     *
     * @param userId 用户id
     */
    public void configPlayer(String userId, String teacherId, TextureView textureView) {

        mTextureView = textureView;
        PublisherFacotry facotry = new PublisherFacotry.Builder(wcrLivePublisherStatusListener)
                .setInstId(APP_ID, APP_ID)//机构id
                .setProjectId(PROJECT_ID)//部 id
                .setUserId(userId)// 户id
                .setAssistantTeacherId(teacherId)//助教id
                .setTeacherId(teacherId)// 师id
                .setVersion(BuildConfig.VERSION_NAME)//客户端版本
                .build();
        facotry.create();
    }

    public void setLivePublisher(ILivePublisher livePublisher) {
        this.mLivePublisher = livePublisher;
        if (mLivePublisher != null) {

            mLivePublisher.setStatisticsListener(wcrPublisherStatisticsListener);

        }
    }

    public void setMirrorMode(int mode) {
        mLivePublisher.setMirrorMode(mode);
    }


    public void startPreview(TextureView mPublishView) {
        mLivePublisher.startPreview(mPublishView, CommonPublisherInerf.WCRLivePublisherViewContentMode.PUBLISHER_VIEW_CONTENT_MODE_CUT);
    }

    public void startPublish(List<PublisherLineInfo> urls) {
        if (mLivePublisher != null) {
            mLivePublisher.startPublish(urls);
        }
    }

    public void stopPublish() {
        if (mLivePublisher != null) {
            mLivePublisher.stopPublish();
        }
    }

    public void stopPreview() {
        if (mLivePublisher != null) {
            mLivePublisher.stopPreview();
        }
    }

    public void destroy() {
        if (mLivePublisher != null) {
            mLivePublisher.destroy();
        }
        if (liveInfoTimer != null) {
            liveInfoTimer.cancel();
            liveInfoTimer = null;
        }
        mTextureView = null;
    }

    public void swichCamera() {
        if (mLivePublisher != null) {
            mLivePublisher.switchCamera();
            if (mLivePublisher.getCameraPosition() == CommonPublisherInerf.WCRCameraPosition.CAMERA_BACK) {
                mLivePublisher.setMirrorMode(CommonPublisherInerf.WCRMirrorMode.Video_Mirror_None);
            } else {
                mLivePublisher.setMirrorMode(CommonPublisherInerf.WCRMirrorMode.Video_Mirror_Preview_Remote);
            }
        }
    }

    public void pushFrame(WCRVideoFrame frame) {
        if (mLivePublisher != null) {
            mLivePublisher.pushExternalVideoFrame(frame);
        }
    }

    /**
     * 开始收集直播日志
     */
    public void startCollectLiveinfo() {
        if (liveInfoTimer != null) {
            liveInfoTimer.cancel();
            liveInfoTimer = null;
        }

        if (mLivePublisher != null && mLivePublisher.isPublishing()) {
            liveInfoTimer = new CountDownTimer(liveInfoDuration, liveInfoGap) {
                @Override
                public void onTick(long millisUntilFinished) {
                    countStatusData();
                    if (liveStatusInfos.size() == liveInfoSize) {
                        liveStatusInfos.remove(0);
                    }
                    liveStatusInfos.add(currentStatusInfo);
                    if (mPushListener != null) {
                        mPushListener.onLiveStatusRefresh(currentStatusInfo);
                    }

                    currentStatusInfo = new HashMap<>();
                }

                @Override
                public void onFinish() {
                    startCollectLiveinfo();
                }
            };
            liveInfoTimer.start();
        }
    }

    private void addLiveStatusData(String key, int value) {
        if (liveStatusMap.get(key) == null) {
            liveStatusMap.put(key, new ArrayList<>());
        }
        liveStatusMap.get(key).add(value);
    }

    private void countStatusData() {
        Set<String> keys = liveStatusMap.keySet();
        if (keys != null & keys.size() > 0) {
            for (String key : keys) {
                List<Integer> integers = liveStatusMap.get(key);
                if (!ListUtils.isEmpty(integers)) {
                    int sum = 0;
                    for (int i : integers) {
                        sum += i;
                    }
                    currentStatusInfo.put(key, sum / integers.size());
                }
            }
        }
        currentStatusInfo.put("publisherError", publisherError);
        currentStatusInfo.put("publisherStatus", publisherStatus);
    }

    public interface IPushListener {
        void initSucc();

        void initFail();

        void onCaptureVideoFrame(WCRVideoFrame wcrVideoFrame);

        void onLiveStatusRefresh(Map<String, Object> liveStatusInfo);

        void onVolumeLevelChange(int i);
    }

    public void setPushListener(IPushListener pushListener) {
        this.mPushListener = pushListener;
    }

    public ArrayList<Map<String, Object>> getLiveStatusInfos() {
        return liveStatusInfos;
    }

    public Map<String, Object> getCurrentStatusInfo() {
        return currentStatusInfo;
    }

    public void startBeauty(XesBeautyOptions options) {
        if (mLivePublisher != null && options != null) {
            mLivePublisher.getBeautyAssisant().enableHumanBeautiful(true);
            WCRBeautyOptions wcrBeautyOptions = new WCRBeautyOptions();
            wcrBeautyOptions.enlargeEyeLevel = options.enlargeEyeLevel;
            wcrBeautyOptions.whitenessLevel = options.whitenessLevel;
            wcrBeautyOptions.smoothLevel = options.smoothLevel;
            wcrBeautyOptions.rednessLevel = options.rednessLevel;
            wcrBeautyOptions.shrinkJawLevel = options.shrinkJawLevel;
            wcrBeautyOptions.shrinkFaceLevel = options.shrinkFaceLevel;
            wcrBeautyOptions.contrastLevel = options.contrastLevel;
            wcrBeautyOptions.narrowFaceLevel = options.narrowFaceLevel;
            wcrBeautyOptions.roundEyeLevel = options.roundEyeLevel;
            wcrBeautyOptions.saturationLevel = options.saturationLevel;
            mLivePublisher.getBeautyAssisant().setBeautyEffectOptions(wcrBeautyOptions);
        }
    }

    public void stopBeauty() {
        if (mLivePublisher != null) {
            mLivePublisher.getBeautyAssisant().enableHumanBeautiful(false);
        }
    }

    /**
     * 设置推流分辨率
     *
     * @param x
     * @param y
     */
    public void setXY(int x, int y) {
        if (mLivePublisher != null) {
            mLivePublisher.setCameraCapturerConfiguration(x, y);
            mLivePublisher.setVideoEncoderConfiguration(x, y);
        }
    }
}
