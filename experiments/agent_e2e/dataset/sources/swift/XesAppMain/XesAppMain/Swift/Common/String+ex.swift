//
//  String+ex.swift
//  CloudLearning_Study_HD
//
//  Created by Dev-Dongfang on 2021/7/1.
//

import Foundation


/**
- Brief 国际化支持
 */
extension String {
    
    /// 国际化支持
    /// - Parameter module: 模块名字
    /// - Returns: 国际化文本内容
    public func localized(module: String="") -> String {
        let bundle = Bundle.xesApp_localizedStringBundle(withModuleName: module)
        return bundle?.localizedString(forKey: self, value: self, table: module) ?? self
    }
}
