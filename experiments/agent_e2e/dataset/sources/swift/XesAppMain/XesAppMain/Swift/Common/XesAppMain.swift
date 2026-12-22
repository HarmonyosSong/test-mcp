//
//  XesAppMain.swift
//  XesAppMain
//
//  Created by WXQ on 2021/12/30.
//

import Foundation
import XesAppCategory

extension String {
    
    /// 国际化支持
    /// - Returns: 国际化后的文本内容
    func localized() -> String {
        return self.localized(module: "XesAppMain")
    }
    
}


extension UIImage {
    
    /// 加载webp图片
    /// - Parameters:
    ///   - module: module名字
    ///   - imageName: 图片名字
    /// - Returns: 获取到的图片
    public static func localImage(name: String) -> UIImage? {
        if let path = Bundle.xesApp_path(withResource: name, inModule: "XesAppMain") {
            return UIImage.xesApp_image(withBundlePath: path)
        }else{
            return nil
        }
    }
}
