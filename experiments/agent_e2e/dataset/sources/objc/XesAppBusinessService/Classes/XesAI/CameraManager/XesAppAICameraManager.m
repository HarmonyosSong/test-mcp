//
//  XesAppAICameraManager.m
//  XesAppBusinessService
//
//  Created by 夏财祥 on 2026/1/9.
//

#import "XesAppAICameraManager.h"
#import <XesAppUIKit/XesAppUIKit.h>
#import <CoreMotion/CoreMotion.h>
#import <XesAppBusinessService/XCLScanPermissions.h>

@interface XesAppAICameraManager ()<AVCapturePhotoCaptureDelegate>

@property (nonatomic, strong) UIView *preview;//展现拍照区域的view
@property (nonatomic, strong) UIImageView *coverImageView;//拍照区域浮层
 
@property (nonatomic, assign) BOOL isCaremaBack;
@property (nonatomic, assign) AVCaptureFlashMode flashMode;
@property (nonatomic, strong) AVCapturePhotoOutput * output;
@property (nonatomic, copy) DidCapturePhotoBlock photoBlock;


@end

@implementation XesAppAICameraManager

- (instancetype)init{
    
    self = [super init];
    if (self) {
        
        self.isCaremaBack = YES;//默认后置摄像头
        self.flashMode = AVCaptureFlashModeAuto;//默认自动闪光灯
    }
    return  self;
}

- (void)configureWithtargetViewLayer:(UIView *)targetView previewRect:(CGRect)preivewRect
{
    self.preview = targetView;
    
    //开始一些相机相关硬件配置
    [self addSession];//创建session
    
    [self addVideoPreviewLayerWithRect:preivewRect];//用session 创建 创建layer
    
    [self addvideoInputBackCamera:self.isCaremaBack];//给session 配置摄像头
    
    [self addVideoFlashlightWithFlashModel:self.flashMode];//配置闪光灯
    
    [self addStillImageOutput];//给session 配置输出
    
}

- (void)takePicture:(DidCapturePhotoBlock)block{
    
    self.photoBlock = block;
    AVCapturePhotoSettings *settings = [AVCapturePhotoSettings photoSettingsWithFormat:@{
        AVVideoCodecKey: AVVideoCodecJPEG,
    }];
    // 2. 判断会话是否启动
        if (!self.session.isRunning) {
            NSLog(@"相机未准备就绪");
            return;
        }
    //          settings.flashMode = self.flashButton.isSelected ? AVCaptureFlashModeOn : AVCaptureFlashModeOff;
    for (AVCaptureOutput *output in self.session.outputs) {
        if ([output isKindOfClass:[AVCapturePhotoOutput class]]) {
            AVCapturePhotoOutput *photoOutput = (AVCapturePhotoOutput *)output;
            if ([[UIDevice currentDevice] userInterfaceIdiom] == UIUserInterfaceIdiomPad) {
                AVCaptureConnection
                 * videoConnection = [photoOutput connectionWithMediaType:AVMediaTypeVideo];
                [videoConnection
                setVideoOrientation:AVCaptureVideoOrientationLandscapeRight];
            }
            
            [photoOutput capturePhotoWithSettings:settings delegate:self];
            break;
        }
    }
}

- (void)switchCameras{
    if (!_deviceInput) {
        return;
    }
    [_session beginConfiguration];
    
    [_session removeInput:_deviceInput];
    self.isCaremaBack = !self.isCaremaBack;
    [self addvideoInputBackCamera:self.isCaremaBack];
    
    [_session commitConfiguration];
}

- (void)configCameraFlashlight{
    
    switch (self.flashMode) {
        case AVCaptureFlashModeAuto:
        {
            self.flashMode = AVCaptureFlashModeOff;
        }
            break;
        case AVCaptureFlashModeOff:
        {
            self.flashMode = AVCaptureFlashModeOn;
        }
            break;
        case AVCaptureFlashModeOn:
        {
            self.flashMode = AVCaptureFlashModeAuto;
        }
            break;
        default:
            break;
    }
    
    [self addVideoFlashlightWithFlashModel:self.flashMode];
    
}

- (void)addCoverImageWithImage:(UIImage *)image{
    
    _coverImageView.image = image;
}
- (void)removeCoverImageWithImage:(UIImage *)image{
    
    _coverImageView.image = nil;
    
}

- (void)addSession{
    
    if (!self.session) {
        AVCaptureSession *session = [[AVCaptureSession alloc]init];
        session.sessionPreset = AVCaptureSessionPresetPhoto;
        self.session = session;
    }
}

- (void)addVideoPreviewLayerWithRect:(CGRect)previewRect{
    
    if (!self.previewLayer) {
        AVCaptureVideoPreviewLayer *previewLayer = [[AVCaptureVideoPreviewLayer alloc]initWithSession:_session];
        previewLayer.videoGravity = AVLayerVideoGravityResizeAspectFill;
        
        self.previewLayer = previewLayer;
        
        [self.preview.layer addSublayer:self.previewLayer];
        
    }
    
    self.previewLayer.frame = previewRect;
}

- (void)addvideoInputBackCamera:(BOOL)back{
    
    NSArray *devices = [AVCaptureDevice devices];
    
    AVCaptureDevice *frontCamera;
    AVCaptureDevice *backCamera;
    //获取 前、后 摄像头
    for (AVCaptureDevice *device in devices) {
        
        if ([device hasMediaType:AVMediaTypeVideo]) {
            
            if ([device position] == AVCaptureDevicePositionBack) {
                
                backCamera = device;
                
            }else if([device position] == AVCaptureDevicePositionFront){
                
                frontCamera = device;
                
            }
        }
    }
    
    NSError *error = nil;
    
    
    if(back){
        AVCaptureDeviceInput *backCameraDeviceInput = [AVCaptureDeviceInput deviceInputWithDevice:backCamera error:&error];
        if (!error) {
            
            if ([_session canAddInput:backCameraDeviceInput]) {
                
                [_session addInput:backCameraDeviceInput];
                self.deviceInput = backCameraDeviceInput;
                
            }else{
                _session.sessionPreset = AVCaptureSessionPresetPhoto;
                [self addvideoInputBackCamera:back];
            }
        }
        
    }else{
        
        AVCaptureDeviceInput *frontCameraDeviceInput = [AVCaptureDeviceInput deviceInputWithDevice:frontCamera error:&error];
        if (!error) {
            
            if ([_session canAddInput:frontCameraDeviceInput]) {
                
                [_session addInput:frontCameraDeviceInput];
                self.deviceInput = frontCameraDeviceInput;
                
            }else{
                NSLog(@"出错啦");
            }
        }
    }
    
    
}

- (AVCaptureConnection *)connectionWithMediaType:(NSString *)mediaType fromConnections:(NSArray *)connections
{
    for ( AVCaptureConnection *connection in connections ) {
        for ( AVCaptureInputPort *port in [connection inputPorts] ) {
            if ( [[port mediaType] isEqual:mediaType] ) {
                return connection;
            }
        }
    }
    return nil;
}

- (void)addVideoFlashlightWithFlashModel:(AVCaptureFlashMode )flashModel{
     
        AVCaptureDevice *device = [AVCaptureDevice defaultDeviceWithMediaType:AVMediaTypeVideo];
        [device lockForConfiguration:nil];
     
        if ([device hasFlash]) {
                device.flashMode = self.flashMode;
            }
     
        [device unlockForConfiguration];
}

- (void)addStillImageOutput{
    
    _output = [[AVCapturePhotoOutput alloc] init];
    if ([_session canAddOutput:_output]) {
        [_session addOutput:_output];
    }
    
    AVCaptureVideoOrientation orientation1 = (AVCaptureVideoOrientation)[XCLScanPermissions videoOrientationFromCurrentDeviceOrientation];
    [self.previewLayer.connection setVideoOrientation:orientation1];
}

- (void)captureOutput:(AVCapturePhotoOutput *)captureOutput didFinishProcessingPhotoSampleBuffer:(nullable CMSampleBufferRef)photoSampleBuffer previewPhotoSampleBuffer:(nullable CMSampleBufferRef)previewPhotoSampleBuffer resolvedSettings:(AVCaptureResolvedPhotoSettings *)resolvedSettings bracketSettings:(nullable AVCaptureBracketedStillImageSettings *)bracketSettings error:(nullable NSError *)error {
    
    NSData *data = [AVCapturePhotoOutput JPEGPhotoDataRepresentationForJPEGSampleBuffer:photoSampleBuffer previewPhotoSampleBuffer:previewPhotoSampleBuffer];
    UIImage *image = [UIImage imageWithData:data];
    CGFloat scale = image.size.width/image.size.height;
    CGFloat screenscale = kXesAppScreenWidth/kXesAppScreenHeight;//
    if (kXesApp_IS_iPhone) {
        screenscale = kXesAppScreenWidth/(kXesAppScreenHeight - 200);
    }
    // scale > screenscale时相对的图片的宽度更宽，需要裁剪宽，否则需要裁剪高,都是采用中心裁剪
    if (scale > screenscale) {
        CGSize size = CGSizeMake(image.size.height*screenscale, image.size.height);
        if (size.width > 0 && size.height > 0) {
            UIGraphicsBeginImageContextWithOptions(size, NO, image.scale);
            [image drawInRect:(CGRect){-(image.size.width - size.width)/2, 0, image.size.width, image.size.height}];
            UIImage *newImage = UIGraphicsGetImageFromCurrentImageContext();
            UIGraphicsEndImageContext();
            if (self.photoBlock) {
                self.photoBlock(newImage);
            }
        }
    } else {
        CGSize size = CGSizeMake(image.size.width, image.size.width/screenscale);
        if (size.width > 0 && size.height > 0) {
            UIGraphicsBeginImageContextWithOptions(size, NO, image.scale);
            [image drawInRect:(CGRect){0, -(image.size.height - size.height)/2, image.size.width,image.size.height}];
            UIImage *newImage = UIGraphicsGetImageFromCurrentImageContext();
            UIGraphicsEndImageContext();
            if (self.photoBlock) {
                self.photoBlock(newImage);
            }
        }
    }
}

-(void)FlashlightON{
    AVCaptureDevice *device =[AVCaptureDevice defaultDeviceWithMediaType:AVMediaTypeVideo];
    //修改前必须先锁定
    [device lockForConfiguration:nil];
    //必须判定是否有闪光灯，否则如果没有闪光灯会崩溃
    if([device hasFlash]) {
        if(device.torchMode==AVCaptureTorchModeOff) {
            device.torchMode=AVCaptureTorchModeOn;
        }else if(device.torchMode==AVCaptureTorchModeOn) {
            device.torchMode=AVCaptureTorchModeOff;
        }
    } else {
        [XesAppToastView showMessage:@"当前设备不支持闪光灯"];
    }
    [device unlockForConfiguration];
}

- (void)closeFlashlight
{
    AVCaptureDevice *device =[AVCaptureDevice defaultDeviceWithMediaType:AVMediaTypeVideo];
    //修改前必须先锁定
    [device lockForConfiguration:nil];
    //必须判定是否有闪光灯，否则如果没有闪光灯会崩溃
    if([device hasFlash]) {
        if(device.torchMode==AVCaptureTorchModeOn) {
            device.torchMode=AVCaptureTorchModeOff;
        }
    }
    [device unlockForConfiguration];
}

- (void)switchCamerasOn:(BOOL)on
{
    dispatch_async(dispatch_get_global_queue(DISPATCH_QUEUE_PRIORITY_DEFAULT, 0), ^{
        if (on) {
            [self.session startRunning];
        } else {
            [self.session stopRunning];
        }
    });
}

#pragma mark - 缩放功能

- (void)setZoomFactor:(CGFloat)zoomFactor {
    AVCaptureDevice *device = self.deviceInput.device;
    if (!device) {
        return;
    }
    
    // 限制缩放范围
    CGFloat minZoom = [self minZoomFactor];
    CGFloat maxZoom = [self maxZoomFactor];
    zoomFactor = MAX(minZoom, MIN(zoomFactor, maxZoom));
    
    NSError *error = nil;
    if ([device lockForConfiguration:&error]) {
        device.videoZoomFactor = zoomFactor;
        [device unlockForConfiguration];
    } else {
        NSLog(@"设置缩放失败: %@", error.localizedDescription);
    }
}

- (CGFloat)currentZoomFactor {
    AVCaptureDevice *device = self.deviceInput.device;
    if (!device) {
        return 1.0;
    }
    return device.videoZoomFactor;
}

- (CGFloat)maxZoomFactor {
    AVCaptureDevice *device = self.deviceInput.device;
    if (!device) {
        return 1.0;
    }
    // 限制最大缩放倍数为5倍，避免画质过度损失
    return MIN(device.activeFormat.videoMaxZoomFactor, 5.0);
}

- (CGFloat)minZoomFactor {
    return 1.0;
}

#pragma mark - 预览暂停/恢复功能

- (void)pausePreview {
    // 暂停 previewLayer 的连接，冻结当前帧
    AVCaptureConnection *connection = self.previewLayer.connection;
    if (connection && connection.isEnabled) {
        connection.enabled = NO;
    }
}

- (void)resumePreview {
    // 恢复 previewLayer 的连接
    AVCaptureConnection *connection = self.previewLayer.connection;
    if (connection && !connection.isEnabled) {
        connection.enabled = YES;
    }
}

@end
