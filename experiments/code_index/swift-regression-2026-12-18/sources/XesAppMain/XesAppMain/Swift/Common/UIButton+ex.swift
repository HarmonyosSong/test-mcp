//
//  UIButton+ex.swift
//  CloudLearning_Study_HD
//
//  Created by zhangxinxin on 2021/7/1.
//

import Foundation
/**
- Brief UIButton扩展类
*/
// MARK: - Properties
public extension UIButton {
    /// 设置 图片 显示状态
    /// - Parameter images: 图片数组
    /// - Parameter controlStates: 状态数组
    final func xesApp_setImages(_ images : [UIImage] , controlStates : [UIControl.State] ){
        for i in 0..<images.count  {
            self.setImage(images[i] , for: controlStates[i])
        }
    }
}

// MARK: - Methods
public extension UIButton {
    /// 定义button相对label的位置
    enum XesAppButtonImagePosition {
            case top          //图片在上，文字在下，垂直居中对齐
            case bottom       //图片在下，文字在上，垂直居中对齐
            case left         //图片在左，文字在右，水平居中对齐
            case right        //图片在右，文字在左，水平居中对齐
    }
    
    /// 设置Button图片的位置
    /// - Parameter style: 图片位置
    /// - Parameter spacing: 按钮图片与文字之间的间隔
    func xesApp_setImagePosition(style: XesAppButtonImagePosition, spacing: CGFloat) {
        // 得到imageView和titleLabel的宽高
        let imageWidth = self.imageView?.extWidth
        let imageHeight = self.imageView?.extHeight
        var labelWidth: CGFloat! = 0.0
        var labelHeight: CGFloat! = 0.0
        labelWidth = self.titleLabel?.intrinsicContentSize.width
        labelHeight = self.titleLabel?.intrinsicContentSize.height
        // 初始化imageEdgeInsets和labelEdgeInsets
        var imageEdgeInsets = UIEdgeInsets.zero
        var labelEdgeInsets = UIEdgeInsets.zero
        // 根据style和space得到imageEdgeInsets和labelEdgeInsets的值
        switch style {
        case .top:
            // 上 左 下 右
            imageEdgeInsets = UIEdgeInsets(top: -labelHeight-spacing/2, left: 0, bottom: 0, right: -labelWidth)
            labelEdgeInsets = UIEdgeInsets(top: 0, left: -imageWidth!, bottom: -imageHeight!-spacing/2, right: 0)
            break;
        case .left:
            imageEdgeInsets = UIEdgeInsets(top: 0, left: -spacing/2, bottom: 0, right: spacing)
            labelEdgeInsets = UIEdgeInsets(top: 0, left: spacing/2, bottom: 0, right: -spacing/2)
            break;
        case .bottom:
            imageEdgeInsets = UIEdgeInsets(top: 0, left: 0, bottom: -labelHeight!-spacing/2, right: -labelWidth)
            labelEdgeInsets = UIEdgeInsets(top: -imageHeight!-spacing/2, left: -imageWidth!, bottom: 0, right: 0)
            break;
        case .right:
            imageEdgeInsets = UIEdgeInsets(top: 0, left: labelWidth+spacing/2, bottom: 0, right: -labelWidth-spacing/2)
            labelEdgeInsets = UIEdgeInsets(top: 0, left: -imageWidth!-spacing/2, bottom: 0, right: imageWidth!+spacing/2)
            break;
        }
        self.titleEdgeInsets = labelEdgeInsets
        self.imageEdgeInsets = imageEdgeInsets
    }
}
