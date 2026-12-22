//
//  XesAppMainCommon.swift
//  XesAppMain
//
//  Created by zhangxinxin on 2021/6/30.
//

import Foundation

/**
- Brief 全局通用常量和方法 闭包
*/

//MARK: Constant
/// 状态栏高度
public let kXesAppStatusBarHeight: CGFloat = UIApplication.shared.statusBarFrame.size.height

/// 获取屏幕当前宽度
public let kXesAppScreenWidth: CGFloat = {
    return UIScreen.main.bounds.size.width
}()
//
//public let kXesAppScreenWidth: CGFloat = UIScreen.main.bounds.size.width
//
//@inline(__always)
//public func screenWidth()->CGFloat{
//    return UIScreen.main.bounds.size.width
//}
//
//var screenWidth1:CGFloat {
//    get{
//        UIScreen.main.bounds.size.width
//    }
////    return UIScreen.main.bounds.size.width
//}

//
//
///// 获取屏幕当前高度
public let kXesAppScreenHeight: CGFloat = {
    return UIScreen.main.bounds.size.height
}()

//MARK: 网络异常提示
public let kXesAppNetworkNoReachabilityMsg: String = "网络不可用，请切换网络后再试".localized()
public let KXesAppNetworkServiceErrorMsg: String = "网络异常，请确认网络正常".localized()
public let KXesAppNetworkTimeOutMsg: String = "网络超时，请稍后重试".localized()


//MARK: Method


//MARK: Closure

/// 全局的Closure
/// 单个、无参数
public typealias XesAppPublicParamClosure = (_ value: Any?) -> Void
/// 返回值
public typealias XesAppPublicValueClosure = (_ value: Any?) -> Any
/// 多参数
public typealias XesAppPublicParamsClosure = (_ value: Any?, _ otherValue: Any?) -> Void


//MARK: UserDefaultsKey
/// 护眼模式
public let kXesAppUserTurnOnEyeshieldModeUserDefaultsKey: String = "kXesAppUserTurnOnEyeshieldModeUserDefaultsKey"
/// 消息
public let kXesAppUserAllowNotification: String = "kXesAppUserAllowNotification"

//MARK: Notification
/// 推送权限变更通知
public let kXesAppPushAuthorityChangeNotification: NSString = "kXesAppPushAuthorityChangeNotification"

