//
//  XCLScanPermissions.h
//  CloudLearning_MyInfoDemo
//
//  Created by gfy on 2017/11/6.
//  Copyright © 2017年 gfy. All rights reserved.
//

#import <Foundation/Foundation.h>
#import <AVFoundation/AVFoundation.h>
#import <UIKit/UIKit.h>
@interface XCLScanPermissions : NSObject

+ (BOOL)cameraPemission;

+ (AVCaptureVideoOrientation) videoOrientationFromCurrentDeviceOrientation;

@end
