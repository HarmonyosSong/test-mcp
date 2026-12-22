//
//  UIView+ex.swift
//  CloudLearning_Study_HD
//
//  Created by zhangxinxin on 2021/7/1.
//

import Foundation
/**
 - Brief  UIView扩展类
*/

// MARK: - Properties
public extension UIView {
    /// Shortcut for frame.origin.x.
    var extLeft : CGFloat {
        get {
            return frame.origin.x
        }
        set(newValue) {
            var tmpFrame : CGRect = frame
            tmpFrame.origin.x     = newValue
            frame                 = tmpFrame
        }
    }
    
    /// Shortcut for frame.origin.y
    var extTop : CGFloat {
        get {
            return frame.origin.y
        }
        set(newValue) {
            var tmpFrame : CGRect = frame
            tmpFrame.origin.y     = newValue
            frame                 = tmpFrame
        }
    }
    
    /// Shortcut for frame.origin.height
    var extHeight : CGFloat {
        get {
            return frame.size.height
        }
        set(newValue) {
            var tmpFrame : CGRect = frame
            tmpFrame.size.height  = newValue
            frame                 = tmpFrame
        }
    }
    
    /// Shortcut for frame.origin.width
    var extWidth : CGFloat {
        get {
            return frame.size.width
        }
        set(newValue) {
            var tmpFrame : CGRect = frame
            tmpFrame.size.width   = newValue
            frame                 = tmpFrame
        }
    }
}

// MARK: - Methods
public extension UIView {
    
    /// 返回分割线
    /// - Parameters:
    ///   - color: #E5E5E5
    ///   - height: 0.5
    /// - Returns: UIView
    final class func xesApp_separatorLine(_ color: UIColor = UIColor.xesApp_color(with: "#E5E5E5", alpha: 1), _ height: CGFloat = 0.5) -> UIView{
        let view = UIView()
        view.backgroundColor = color
        view.extHeight = height;
        view.extWidth = kXesAppScreenWidth
        return view
    }
}
