//
//  UIImage+ex.swift
//  CloudLearning_Study_HD
//
//  Created by Dev-Dongfang on 2021/7/1.
//

import Foundation


extension UIImage {
    
    /// 加载本地图片
    /// - Parameters:
    ///   - module: module名字
    ///   - imageName: 图片名字
    /// - Returns: 获取到的图片
    public static func localImage(name: String, bundleName: String?) -> UIImage? {
        if let path = Bundle.xesApp_path(withResource: name, inModule: bundleName) {
            return UIImage.xesApp_image(withBundlePath: path)
        }else{
            return nil
        }
    }
}
