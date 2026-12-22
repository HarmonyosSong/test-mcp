//
//  UILabel+ex.swift
//  CloudLearning_Study_HD
//
//  Created by zhangxinxin on 2021/7/1.
//

import Foundation
/**
- Brief UILabel扩展类
*/
public extension UILabel {

    /// 构造UILabel；设置label各个属性
    /// - Parameters:
    ///   - textColor: textColor
    ///   - font: font
    ///   - textAlignment: textAlignment
    ///   - numberOfLines: numberOfLines
    convenience init(textColor: UIColor , font: UIFont? , textAlignment: NSTextAlignment = .left , numberOfLines: Int = 0 , text: String = "" ){
        self.init()
        self.text = text
        self.textColor = textColor
        self.font = font
        self.textAlignment = textAlignment
        self.numberOfLines = numberOfLines
    }
    
    /// 返回Label高度
    var xesApp_requiredHeight: CGFloat {
        let label = UILabel(frame: CGRect(x: 0, y: 0, width: frame.width, height: CGFloat.greatestFiniteMagnitude))
        label.numberOfLines = 0
        label.lineBreakMode = NSLineBreakMode.byWordWrapping
        label.font = font
        label.text = text
        label.attributedText = attributedText
        label.sizeToFit()
        return label.frame.height
    }
}
 
