package com.tal.xes.library.live;

import android.os.Bundle;
import androidx.fragment.app.Fragment;
import android.view.LayoutInflater;
import android.view.TextureView;
import android.view.View;
import android.view.ViewGroup;
import android.widget.FrameLayout;

import com.weclassroom.weiduan.publisher.PublisherLineInfo;

import java.util.List;

/**
 * Author: 刘焰宇
 * Description:
 * Date: 2020-02-12
 */
public class XesLivePushFragment extends Fragment {

    private FrameLayout mContentView;
    private TextureView mTextureView;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
    }

    @Override
    public View onCreateView(LayoutInflater inflater, ViewGroup container, Bundle savedInstanceState) {
        mContentView = new FrameLayout(getActivity());
        mContentView.setLayoutParams(new ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        mTextureView = new TextureView(getActivity());
        mTextureView.setLayoutParams(new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        mContentView.addView(mTextureView);

        return mContentView;
    }

    public void initPushPlayer(String userId, String teacherId, XesLivePushManager.IPushListener pushListener) {
        XesLivePushManager.getInstance().setPushListener(pushListener);
        XesLivePushManager.getInstance().configPlayer(userId, teacherId, mTextureView);
    }

    public void startPush(List<PublisherLineInfo> urls) {
        XesLivePushManager.getInstance().startPublish(urls);
    }


    public TextureView getTextureView() {
        return mTextureView;
    }


}