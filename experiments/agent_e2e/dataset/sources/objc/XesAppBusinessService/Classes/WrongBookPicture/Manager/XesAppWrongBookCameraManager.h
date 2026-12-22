//
//  XesAppWrongBookCameraManager.h
//  XesAppBusinessService
//
//  Created by 夏财祥 on 2025/1/7.
//

#import <Foundation/Foundation.h>
#import <AVFoundation/AVFoundation.h>
NS_ASSUME_NONNULL_BEGIN

//拍照后的回调，传递拍摄的照片
typedef void(^DidCapturePhotoBlock)(UIImage *stillImage);

@interface XesAppWrongBookCameraManager : NSObject

//AVCaptureSession对象来执行输入设备和输出设备之间的数据传递
@property (nonatomic, strong) AVCaptureSession *session;
 
//预览图层，来显示照相机拍摄到的画面
@property (nonatomic, strong) AVCaptureVideoPreviewLayer *previewLayer;
 
//AVCaptureDeviceInput对象是输入流
@property (nonatomic, strong) AVCaptureDeviceInput *deviceInput;
 
//照片输出流对象
@property (nonatomic, strong) AVCaptureStillImageOutput *stillImageOutput;
 
//拍照区域
@property (nonatomic, assign) CGRect previewLayerFrame;
 
/* 为其他类提供的自定义接口 */
 
//设置拍照区域 (其中targetView为要展示拍照界面的view)
- (void)configureWithtargetViewLayer:(UIView *)targetView previewRect:(CGRect)preivewRect;
 
//拍照成功回调
- (void)takePicture:(DidCapturePhotoBlock)block;
 
//添加/移除相机浮层（如果有需求要在相机拍照区域添加浮层的时候使用）
- (void)addCoverImageWithImage:(UIImage *)image;
- (void)removeCoverImageWithImage:(UIImage *)image;
 
//前后摄像头切换
- (void)switchCameras;
 
//闪光灯切换
- (void)configCameraFlashlight;

// 手电筒
- (void)FlashlightON;
- (void)closeFlashlight;

- (void)switchCamerasOn:(BOOL)on;


@end

NS_ASSUME_NONNULL_END
