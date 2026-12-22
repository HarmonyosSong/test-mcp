//
//  XCLScanEngine.m
//  CloudLearning_MyInfoDemo
//
//  Created by gfy on 2017/11/7.
//  Copyright © 2017年 gfy. All rights reserved.
//

#import "XCLScanEngine.h"
#import <XesAppControl/XesAppToastView.h>
#import <XesAppUIKit/XesAppMacro.h>
#import "XesAppBusinessService.h"
#import <XesAppTools/XesAppSafeDeInfoManager.h>
#import <XesAppKit/XesAppLoggerManager.h>

@interface XCLScanEngine()<AVCaptureMetadataOutputObjectsDelegate>{
    BOOL bNeedScanResult;
}
@property (assign,nonatomic)AVCaptureDevice * device;
@property (strong,nonatomic)AVCaptureDeviceInput * input;
@property (strong,nonatomic)AVCaptureMetadataOutput * output;
@property (strong,nonatomic)AVCaptureSession * session;
@property (strong,nonatomic)AVCaptureVideoPreviewLayer * preview;

//@property(nonatomic,strong)  AVCaptureStillImageOutput *stillImageOutput;//拍照

@property(nonatomic,assign)BOOL isNeedCaputureImage;

//扫码结果
//@property (nonatomic, strong) NSMutableArray<LBXScanResult*> *arrayResult;
@property (nonatomic, strong) NSMutableArray<XCLScanResult *> *arrayResult;

//扫码类型
@property (nonatomic, strong) NSArray* arrayBarCodeType;

/**
 @brief  视频预览显示视图
 */
//@property (nonatomic,weak)UIView *videoPreView;


/*!
 *  扫码结果返回
 */
@property(nonatomic,copy)void (^blockScanResult)(NSArray<XCLScanResult *> *array);

/// 用于记录扫码时间定时器
@property (nonatomic, strong) NSTimer *recordTimer;
/// 时间
@property (nonatomic, assign) NSInteger recordNum;

@end
@implementation XCLScanEngine


- (void)setNeedCaptureImage:(BOOL)isNeedCaputureImg
{
    _isNeedCaputureImage = isNeedCaputureImg;
}


//- (instancetype)initWithPreView:(UIView*)preView ObjectType:(NSArray*)objType cropRect:(CGRect)cropRect success:(void(^)(NSArray<LBXScanResult*> *array))block
- (instancetype)initWithPreView:(UIView*)preView ObjectType:(NSArray*)objType cropRect:(CGRect)cropRect success:(void(^)(NSArray<XCLScanResult *> *array))block
{
    if (self = [super init]) {
        [self initParaWithPreView:preView ObjectType:objType cropRect:cropRect success:block];
    }
    return self;
}

- (instancetype)initWithPreView:(UIView*)preView ObjectType:(NSArray*)objType success:(void(^)(NSArray<XCLScanResult *> *array))block
{
    if (self = [super init]) {
        
        [self initParaWithPreView:preView ObjectType:objType cropRect:CGRectZero success:block];
    }
    
    return self;
}


- (void)initParaWithPreView:(UIView*)videoPreView ObjectType:(NSArray*)objType cropRect:(CGRect)cropRect success:(void(^)(NSArray *array))block
{
    self.arrayBarCodeType = objType;
    self.blockScanResult = block;
//    self.videoPreView = videoPreView;
    
    _device = [AVCaptureDevice defaultDeviceWithMediaType:AVMediaTypeVideo];
    
    if (!_device) {
        return;
    }
    
    // Input
    _input = [AVCaptureDeviceInput deviceInputWithDevice:self.device error:nil];
    if ( !_input  )
        return ;
    
    
    bNeedScanResult = YES;
    
    // //创建输出流
    _output = [[AVCaptureMetadataOutput alloc]init];
    //设置代理 在主线程里刷新
    [_output setMetadataObjectsDelegate:self queue:dispatch_get_main_queue()];
    
    //设置有效扫描区域
    if ( !CGRectEqualToRect(cropRect,CGRectZero) )
    {
        _output.rectOfInterest = cropRect;
    }
    


    /*
     // Setup the still image file output
     */
    //    AVCapturePhotoOutput
    
//    _stillImageOutput = [[AVCaptureStillImageOutput alloc] init];
//    NSDictionary *outputSettings = [[NSDictionary alloc] initWithObjectsAndKeys:
//                                    AVVideoCodecJPEG, AVVideoCodecKey,
//                                    nil];
//    [_stillImageOutput setOutputSettings:outputSettings];
    
    // Session
    _session = [[AVCaptureSession alloc]init];
    [_session setSessionPreset:AVCaptureSessionPresetHigh];
    
    // _session.
    
    // videoScaleAndCropFactor
    
    if ([_session canAddInput:_input])
    {
        [_session addInput:_input];
    }
    
    if ([_session canAddOutput:_output])
    {
        [_session addOutput:_output];
    }
    
//    if ([_session canAddOutput:_stillImageOutput])
//    {
//        [_session addOutput:_stillImageOutput];
//    }
    
    
    
    
    // 条码类型 AVMetadataObjectTypeQRCode
    // _output.metadataObjectTypes =@[AVMetadataObjectTypeQRCode];
    
    if (!objType) {
        objType = [self defaultMetaDataObjectTypes];
    }
    
    _output.metadataObjectTypes = objType;
    
    // Preview
    _preview =[AVCaptureVideoPreviewLayer layerWithSession:_session];
    _preview.videoGravity = AVLayerVideoGravityResizeAspectFill;
    
    AVCaptureVideoOrientation orientation1 = (AVCaptureVideoOrientation)[XCLScanPermissions videoOrientationFromCurrentDeviceOrientation];
    [_preview.connection setVideoOrientation:orientation1];

    CGRect frame = videoPreView.frame;
    frame.origin = CGPointZero;
    _preview.frame = frame;
    
    [videoPreView.layer insertSublayer:self.preview atIndex:0];
    
    kWeakSelf
    [[NSNotificationCenter defaultCenter] addObserverForName:AVCaptureInputPortFormatDescriptionDidChangeNotification
                                                      object:nil
                                                       queue:[NSOperationQueue currentQueue]
                                                  usingBlock: ^(NSNotification *_Nonnull note) {
//                                                      _output.rectOfInterest = [_preview metadataOutputRectOfInterestForRect:CGRectMake(206, 84, 255, 255)];// 如果不设置，整个屏幕都可以扫

        weakSelf.output.rectOfInterest = [weakSelf.preview metadataOutputRectOfInterestForRect:cropRect];// 如果不设置，整个屏幕都可以扫

                                                      
                                                  }];
    
    
    //先进行判断是否支持控制对焦,不开启自动对焦功能，很难识别二维码。
    if (_device.isFocusPointOfInterestSupported &&[_device isFocusModeSupported:AVCaptureFocusModeAutoFocus])
    {
        [_input.device lockForConfiguration:nil];
        [_input.device setFocusMode:AVCaptureFocusModeContinuousAutoFocus];
        [_input.device unlockForConfiguration];
    }
}

- (CGFloat)getVideoMaxScale
{
//    [_input.device lockForConfiguration:nil];
//    AVCaptureConnection *videoConnection = [self connectionWithMediaType:AVMediaTypeVideo fromConnections:[[self stillImageOutput] connections]];
//    CGFloat maxScale = videoConnection.videoMaxScaleAndCropFactor;
//    [_input.device unlockForConfiguration];
//
//    return maxScale;
    return 1.0;
    
}

- (void)setVideoScale:(CGFloat)scale
{
//    [_input.device lockForConfiguration:nil];
//
//    AVCaptureConnection *videoConnection = [self connectionWithMediaType:AVMediaTypeVideo fromConnections:[[self stillImageOutput] connections]];
//
//    CGFloat zoom = scale / videoConnection.videoScaleAndCropFactor;
//
//    videoConnection.videoScaleAndCropFactor = scale;
//
//    [_input.device unlockForConfiguration];
//
//    CGAffineTransform transform = _videoPreView.transform;
//
//    _videoPreView.transform = CGAffineTransformScale(transform, zoom, zoom);
    
}

- (void)setScanRect:(CGRect)scanRect
{
    //识别区域设置
    if (_output) {
        _output.rectOfInterest = [self.preview metadataOutputRectOfInterestForRect:scanRect];
    }
    
}

- (void)changeScanType:(NSArray*)objType
{
    _output.metadataObjectTypes = objType;
}

- (void)startScan
{
    if ( _input && !_session.isRunning )
    {
        [_session startRunning];
        bNeedScanResult = YES;
        /// 开始扫码计时
        [self addTimer];
        
//        [_videoPreView.layer insertSublayer:self.preview atIndex:0];
        
        // [_input.device addObserver:self forKeyPath:@"torchMode" options:0 context:nil];
    }
    bNeedScanResult = YES;
}

/// 开始扫码计时
- (void)addTimer {
    _recordNum = 0;
    NSTimer *timer = [NSTimer timerWithTimeInterval:1.0 target:self selector:@selector(timerAction) userInfo:nil repeats:YES];
    [[NSRunLoop mainRunLoop] addTimer:timer forMode:NSRunLoopCommonModes];
    self.recordTimer = timer;
}

- (void)timerAction {
    _recordNum++;
    if (_recordNum == 10) {
        [XesAppToastView showWithStyle:XesAppToastViewStyleTip message:XesAppBSLocalizedString(@"二维码识别失败了，重试一下吧")];
        [self stopTimer];
    }
}
/// 结束扫码计时
- (void)stopTimer {
    if ([_recordTimer isValid]) {
        [_recordTimer invalidate];
        _recordTimer = nil;
        _recordNum = 0;
    }
}

- (void)observeValueForKeyPath:(NSString *)keyPath ofObject:(id)object change:(NSDictionary *)change context:(void *)context
{
    if ( object == _input.device ) {
        
        XESAPPLOG(@"flash change");
    }
}

- (void)stopScan
{
    bNeedScanResult = NO;
    if ( _input && _session.isRunning )
    {
        bNeedScanResult = NO;
        [_session stopRunning];
        
        // [self.preview removeFromSuperlayer];
    }
    [self stopTimer];
}

- (void)setTorch:(BOOL)torch {
    
    [self.input.device lockForConfiguration:nil];
    self.input.device.torchMode = torch ? AVCaptureTorchModeOn : AVCaptureTorchModeOff;
    [self.input.device unlockForConfiguration];
}

- (void)changeTorch
{
    AVCaptureTorchMode torch = self.input.device.torchMode;
    
    switch (_input.device.torchMode) {
        case AVCaptureTorchModeAuto:
            break;
        case AVCaptureTorchModeOff:
            torch = AVCaptureTorchModeOn;
            break;
        case AVCaptureTorchModeOn:
            torch = AVCaptureTorchModeOff;
            break;
        default:
            break;
    }
    
    [_input.device lockForConfiguration:nil];
    _input.device.torchMode = torch;
    [_input.device unlockForConfiguration];
}


-(UIImage *)getImageFromLayer:(CALayer *)layer size:(CGSize)size
{
    if (size.width <= 0 || size.width <= 0) {
        return [[UIImage alloc] init];
    }
    UIGraphicsBeginImageContextWithOptions(size, YES, [[UIScreen mainScreen]scale]);
    [layer renderInContext:UIGraphicsGetCurrentContext()];
    UIImage *image = UIGraphicsGetImageFromCurrentImageContext();
    UIGraphicsEndImageContext();
    
    return image;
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

- (void)captureImage
{
//    AVCaptureConnection *stillImageConnection = [self connectionWithMediaType:AVMediaTypeVideo fromConnections:[[self stillImageOutput] connections]];
//
//
//    [[self stillImageOutput] captureStillImageAsynchronouslyFromConnection:stillImageConnection
//                                                         completionHandler:^(CMSampleBufferRef imageDataSampleBuffer, NSError *error)
//     {
//         [self stopScan];
//
//         if (imageDataSampleBuffer)
//         {
//             NSData *imageData = [AVCaptureStillImageOutput jpegStillImageNSDataRepresentation:imageDataSampleBuffer];
//
//             UIImage *img = [UIImage imageWithData:imageData];
//
//             for (LBXScanResult* result in _arrayResult) {
//
//                 result.imgScanned = img;
//             }
//         }
//
//         if (_blockScanResult)
//         {
//             _blockScanResult(_arrayResult);
//         }
//
//     }];
}


#pragma mark AVCaptureMetadataOutputObjectsDelegate
- (void)captureOutput2:(AVCaptureOutput *)captureOutput didOutputMetadataObjects:(NSArray *)metadataObjects fromConnection:(AVCaptureConnection *)connection
{
    
    
    //识别扫码类型
    for(AVMetadataObject *current in metadataObjects)
    {
        if ([current isKindOfClass:[AVMetadataMachineReadableCodeObject class]] )
        {
            
            NSString *scannedResult = [(AVMetadataMachineReadableCodeObject *) current stringValue];
            XESAPPLOG(@"type:%@",current.type);
            XESAPPLOG(@"result:%@",scannedResult);
            
            
            
            
            
            //测试可以同时识别多个二维码
        }
    }
    
    
    
}
- (void)captureOutput:(AVCaptureOutput *)captureOutput didOutputMetadataObjects:(NSArray *)metadataObjects fromConnection:(AVCaptureConnection *)connection
{
    if (!bNeedScanResult) {
        return;
    }
    
    bNeedScanResult = NO;
    
    if (!_arrayResult) {
        
        self.arrayResult = [NSMutableArray arrayWithCapacity:1];
    }
    else
    {
        [_arrayResult removeAllObjects];
    }
    
    //识别扫码类型
    for(AVMetadataObject *current in metadataObjects)
    {
        if ([current isKindOfClass:[AVMetadataMachineReadableCodeObject class]] )
        {
            bNeedScanResult = NO;
            
            XESAPPLOG(@"type:%@",current.type);
            NSString *scannedResult = [(AVMetadataMachineReadableCodeObject *) current stringValue];
            
            if (scannedResult && ![scannedResult isEqualToString:@""])
            {
                XCLScanResult *result = [XCLScanResult new];
                result.stringValue = scannedResult;
                result.type = current.type;
                [_arrayResult addObject:result];
            }
            //测试可以同时识别多个二维码
        }
    }
    
    if (_arrayResult.count < 1)
    {
        bNeedScanResult = YES;
        return;
    }
    
    if (_isNeedCaputureImage)
    {
        [self captureImage];
    }
    else
    {
        [self stopScan];
        
        if (_blockScanResult) {
            _blockScanResult(_arrayResult);
        }
    }
}


/**
 @brief  默认支持码的类别
 @return 支持类别 数组
 */
- (NSArray *)defaultMetaDataObjectTypes
{
    NSMutableArray *types = [@[AVMetadataObjectTypeQRCode,
                               AVMetadataObjectTypeUPCECode,
                               AVMetadataObjectTypeCode39Code,
                               AVMetadataObjectTypeCode39Mod43Code,
                               AVMetadataObjectTypeEAN13Code,
                               AVMetadataObjectTypeEAN8Code,
                               AVMetadataObjectTypeCode93Code,
                               AVMetadataObjectTypeCode128Code,
                               AVMetadataObjectTypePDF417Code,
                               AVMetadataObjectTypeAztecCode] mutableCopy];
    
    if (floor(NSFoundationVersionNumber) > NSFoundationVersionNumber_iOS_8_0)
    {
        [types addObjectsFromArray:@[
                                     AVMetadataObjectTypeInterleaved2of5Code,
                                     AVMetadataObjectTypeITF14Code,
                                     AVMetadataObjectTypeDataMatrixCode
                                     ]];
    }
    
    return types;
}

#pragma mark --识别条码图片
+ (void)recognizeImage:(UIImage*)image success:(void(^)(NSArray<XCLScanResult*> *array))block;
{
    if ([[UIDevice xesAppOnlyV] floatValue] < 8.0 )
    {
        if (block) {
            XCLScanResult *result = [[XCLScanResult alloc]init];
            result.stringValue = @"只支持ios8.0之后系统";
            block(@[result]);
        }
        return;
    }

    CIDetector*detector = [CIDetector detectorOfType:CIDetectorTypeQRCode context:nil options:@{ CIDetectorAccuracy : CIDetectorAccuracyHigh }];
    NSArray *features = [detector featuresInImage:[CIImage imageWithCGImage:image.CGImage]];
    NSMutableArray<XCLScanResult *> *mutableArray = [[NSMutableArray alloc]initWithCapacity:1];
    for (int index = 0; index < [features count]; index ++)
    {
        CIQRCodeFeature *feature = [features objectAtIndex:index];
        NSString *scannedResult = feature.messageString;
        XESAPPLOG(@"result:%@",scannedResult);
        
        XCLScanResult *item = [XCLScanResult new];
        item.stringValue = scannedResult;
        item.type = CIDetectorTypeQRCode;
        
//        LBXScanResult *item = [[LBXScanResult alloc]init];
//        item.strScanned = scannedResult;
//        item.strBarCodeType = CIDetectorTypeQRCode;
//        item.imgScanned = image;
        [mutableArray addObject:item];
    }
    if (block) {
        block(mutableArray);
    }
}

- (void)dealloc {
    XESAPPLOG(@"%@ dealloc", NSStringFromClass([self class]));
    [[NSNotificationCenter defaultCenter]removeObserver:self];
}

@end
