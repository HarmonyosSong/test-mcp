//
//  UIColor+ex.swift
//  CloudLearning_Study_HD
//
//  Created by zhangxinxin on 2021/6/30.
//


/**
- Brief UIColor扩展类，根据hex值创建UIColor
 */

import UIKit

public typealias RGBSpaceTuple = (red: CGFloat, green: CGFloat, blue: CGFloat)
public protocol UIColorDecodeAble {
    /// hex值解码方法
    func decode() -> RGBSpaceTuple
}

extension String: UIColorDecodeAble {
    public func decode() -> RGBSpaceTuple {
        var hexColor = self
        if hexColor.hasPrefix("#") {
            hexColor.removeFirst()
        }
        //获取关键位置Index
        let index0 = hexColor.startIndex
        let index2 = hexColor.index(index0, offsetBy: 2)
        let index4 = hexColor.index(index0, offsetBy: 4)
        let index6 = hexColor.index(index0, offsetBy: 6)
        // 转换进行转换，并保存
        var red:UInt32 = 0, green:UInt32 = 0, blue:UInt32 = 0
        Scanner(string: String(hexColor[index0..<index2])).scanHexInt32(&red)
        Scanner(string: String(hexColor[index2..<index4])).scanHexInt32(&green)
        Scanner(string: String(hexColor[index4..<index6])).scanHexInt32(&blue)
        return (CGFloat(red), CGFloat(green), CGFloat(blue))
    }
}

extension Int: UIColorDecodeAble {
    public func decode() -> RGBSpaceTuple {
        let red     = CGFloat(((self & 0xFF0000) >> 16))
        let green   = CGFloat(((self & 0xFF00) >> 8))
        let blue    = CGFloat(self & 0xFF)
        return (red, green, blue)
    }
}

extension UIColor {
    /// 根据颜色十六进制代码获取颜色
    /// - Parameters:
    ///   - hex: 色值，Int 或者 String
    ///   - alpha: 透明度
    /// - Returns: 生成的颜色
    public final class func xesApp_color(with hex: UIColorDecodeAble, alpha: CGFloat = 1.0) -> UIColor {
        let (r, g, b) = hex.decode()
        return UIColor(red: r / 255.0, green: g/255.0, blue: b/255.0, alpha: alpha)
    }
}



/**
- Brief 根据当前颜色生成图片
 */

public extension UIColor {

    /// 颜色转UIImage
    /// - Parameter size: 尺寸
    final func xesApp_colorTransImage(_ size: CGSize) -> UIImage? {
        var resultImage: UIImage? = nil
        let rect = CGRect(x: 0, y: 0, width: size.width, height: size.height)
        if (rect.size.width > 0 && rect.size.height > 0) {
            UIGraphicsBeginImageContextWithOptions(rect.size, false, UIScreen.main.scale)
            guard let context = UIGraphicsGetCurrentContext() else {
                return resultImage
            }
            context.setFillColor(self.cgColor)
            context.fill(rect)
            resultImage = UIGraphicsGetImageFromCurrentImageContext()
            UIGraphicsEndImageContext()
        }
        return resultImage
    }
}
