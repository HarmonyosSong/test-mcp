//
//  XesAppSettingViewController.swift
//  XesAppSwift
//
//  Created by 邢坤坤 on 2022/11/21.
//

import Foundation
import UIKit
import SnapKit
import XesAppMain

struct XesAppSettingOptionModel  {
    var id :String
    var name :String
    var url :String
    
    init(dic :NSDictionary) {
        self.id   = (dic["id"] as? String)!
        self.name = (dic["name"] as? String)!
        self.url  = (dic["url"] as? String)!
    }
}


@objc public class XesAppSettingViewController: XesAppMainViewController {
    // MARK: 枚举定义Cell类目
    @objc public enum XesAppSettingCellType: Int {
        case CellTypeOfAccountAndSecurity     /// 帐号与安全
        case CellTypeOfMessageNotification    /// 消息提醒
        case CellTypeOfEyeshield              /// 护眼模式
        case CellTypeOfChangeLanguage         /// 切换语言
        case CellTypeOfSyncCalendar           /// 同步课表至手机日历
        case CellTypeOfPrivacy                /// 隐私策略
        case CellTypeOfClearCache             /// 清理缓存
        case CellTypeOfSatisfactionSurvey     /// 满意度调查
        case CellTypeOfHelpAndFeedback        /// 帮助与反馈
        case CellTypeOfAboutUs                /// 关于我们
        case CellTypeOfChangePhoneNumber      /// 更换解绑手机号
        case CellTypeOfChangePassword         /// 修改密码
        case CellTypeOfUserAgreement          /// 用户协议
        case CellTypeOfVersion                /// 版本号
        case CellTypeOfLogoutAndSwitchStudent /// 新UI切换学员与退出登录(buttonViewCell)
        case CellTypeOfCloseAccount           /// 注销账户
        case CellTypeOfGiveGoodComment        /// 给个好评
        case CellTypeOfPrivateTestExperience  /// 内测体验
        case CellTypeOfPlanting               /// 种树功能
    }
    
    // MARK: ID定义及URL定义
    private let kXesAppViewCellId            = "viewCellId"
    private let kXesAppButtonCellId          = "buttonCellId"
    private let kXesAppSatisfactionSurveyUrl = "/h5/help/satisficing" /// 满意度调查
    private let kXesAppHelpAndFeedbackUrl    = "/h5/help/submit"      /// 帮助与反馈
    private let kXesAppMineSettingAboutUrl   = "/h5/about"            /// 关于
    
    // MARK: 属性
    private var pushSwitchView :UISwitch?
    private var eyeSwitchView  :UISwitch?
    private var calendarSwitchView :UISwitch?
    private var isMessageNotificationSwitchOn = false
    private var calendarListDiskCacheSize = 0
    private var databaseArray:[XesAppSettingCellType] = []
    private var optionModel:XesAppSettingOptionModel?
    
    
    // MARK: 生命周期
    public override func viewDidLoad() {
        super.viewDidLoad()
        navigationItem.title = "设置".localized()
        view.backgroundColor = UIColor.white
        
        networkRequest()                   /// 接口数据请求
        prepareData()                      /// 处理数据
        setUpSubviews()                    /// 布局列表
        if !XesAppAccSDK.isSeniorApp() {   /// 高中App不查看通知权限
            manageApply()
        }
        gainClassListCacheSize()           /// 获取课程列表缓存大小
    }
    public override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        self.tableView.reloadData()        /// 刷新列表
    }
    deinit {
        print("-- XesAppSettingViewController 释放了")
        NotificationCenter.default.removeObserver(self)
    }
    
    // MARK: 视图布局约束
    private func setUpSubviews(){
        view.addSubview(tableView)
        tableView.snp.makeConstraints { (make) in
            make.edges.equalToSuperview()
        }
    }
    
    // MARK: 通知
    private func manageApply() {
        if XesAppUserCenterManager.isLogined() {
            /// 注册通知
            NotificationCenter.default.addObserver(self, selector: #selector(updateSwitchState), name: kXesAppPushAuthorityChangeNotification as NSNotification.Name, object: nil)
            XesAppPushManager.shared().checkAndUpdatePushAutority(fromModule: "设置") {
                self.updateSwitchState()
            }
        }
    }
    
    // MARK: 网络请求
    private func networkRequest() {
        XesAppLoadingView.show(in: view)
        XesAppMainNetworkService.getSettingOptionsListDataSuccessBlock { object, resultData in
            XesAppLoadingView.hide(in: self.view)
            if let resultDataDict = resultData as? [String:Any],
               let array = resultDataDict["data"] as? [[String:String]]{
                let modelArray = array.map {XesAppSettingOptionModel.init(dic: $0 as NSDictionary)}
                self.optionModel  = modelArray.first
                // self.settingDataArray = modelArray as NSArray
            }
            self.prepareData()
            self.tableView.reloadData()
        } fail: { error, statusCode, errorMsg in
            XesAppLoadingView.hide(in: self.view)
            self.prepareData()
        }
    }
    /// 网络异常提示
    private func showErrorToast() {
        let msg :String = XesAppNetworkReachabilityManager.isNetReachability() ? KXesAppNetworkServiceErrorMsg : kXesAppNetworkNoReachabilityMsg
        XesAppToastView.showMessage(msg)
    }
    
    // MARK: 组装数据
    private func prepareData() {
        if XesAppAccSDK.isSeniorApp() { ///高中APP
            if XesAppUCConfigManager.shareInstance().showMoreService == "1" { ///非审核期间
                if XesAppUserCenterManager.isLogined() { ///用户登录状态
                    databaseArray = [.CellTypeOfAccountAndSecurity,
                                     .CellTypeOfEyeshield,
                                     .CellTypeOfChangeLanguage,
                                     .CellTypeOfSyncCalendar,
                                     .CellTypeOfPrivacy,
                                     .CellTypeOfClearCache,
                                     .CellTypeOfAboutUs,
                                     .CellTypeOfLogoutAndSwitchStudent]
                } else {///用户非登录状态
                    databaseArray = [.CellTypeOfAccountAndSecurity,
                                     .CellTypeOfEyeshield,
                                     .CellTypeOfChangeLanguage,
                                     .CellTypeOfPrivacy,
                                     .CellTypeOfClearCache,
                                     .CellTypeOfAboutUs]}
            } else { ///审核期间
                if XesAppUserCenterManager.isLogined() { ///用户登录状态
                    databaseArray = [.CellTypeOfAccountAndSecurity,
                                     .CellTypeOfEyeshield,
                                     .CellTypeOfChangeLanguage,
                                     .CellTypeOfPrivacy,
                                     .CellTypeOfClearCache,
                                     .CellTypeOfAboutUs,
                                     .CellTypeOfLogoutAndSwitchStudent]
                } else {
                    databaseArray = [.CellTypeOfAccountAndSecurity,
                                     .CellTypeOfEyeshield,
                                     .CellTypeOfChangeLanguage,
                                     .CellTypeOfPrivacy,
                                     .CellTypeOfClearCache,
                                     .CellTypeOfAboutUs]
                }
            }
        }else{ ///素养APP
            if XesAppUCConfigManager.shareInstance().showMoreService == "1" { ///非审核期间
                if XesAppUserCenterManager.isLogined() { ///用户登录状态
                    databaseArray = [.CellTypeOfAccountAndSecurity,
                                     .CellTypeOfMessageNotification,
                                     .CellTypeOfEyeshield,
                                     .CellTypeOfChangeLanguage,
                                     .CellTypeOfSyncCalendar,
                                     .CellTypeOfPrivacy,
                                     .CellTypeOfClearCache,
                                     .CellTypeOfSatisfactionSurvey,
                                     .CellTypeOfHelpAndFeedback,
                                     .CellTypeOfAboutUs,
                                     .CellTypeOfLogoutAndSwitchStudent
                    ]
                    if self.optionModel?.id == "tree" {
                        databaseArray.insert(.CellTypeOfPlanting, at: 5)
                    }
                } else {///用户非登录状态
                    databaseArray = [.CellTypeOfAccountAndSecurity,
                                     .CellTypeOfEyeshield,
                                     .CellTypeOfChangeLanguage,
                                     .CellTypeOfPrivacy,
                                     .CellTypeOfClearCache,
                                     .CellTypeOfSatisfactionSurvey,
                                     .CellTypeOfHelpAndFeedback,
                                     .CellTypeOfAboutUs]}
            } else { ///审核期间
                databaseArray = [.CellTypeOfAccountAndSecurity,
                                 .CellTypeOfEyeshield,
                                 .CellTypeOfChangeLanguage,
                                 .CellTypeOfPrivacy,
                                 .CellTypeOfClearCache,
                                 .CellTypeOfSatisfactionSurvey,
                                 .CellTypeOfAboutUs
                ]
                if XesAppUserCenterManager.isLogined() { ///用户登录状态
                    databaseArray.append(.CellTypeOfLogoutAndSwitchStudent)
                }
            }
        }
    }
    
    // MARK: 公共方法
    /// 更新按钮状态
    @objc private func updateSwitchState() {
        if XesAppUserCenterManager.share().userInfo?.user.stu_id?.count == 0 {
            return;
        }
        UIDevice.xesApp_userNotificationStatus { authorized in
            if authorized == false {
                self.isMessageNotificationSwitchOn = false
                self.pushSwitchView?.isOn = false
                UserDefaults.standard.set(self.isMessageNotificationSwitchOn, forKey: kXesAppUserAllowNotification)
                return
            } else {
                XesAppMainNetworkService.getMsgPushSwicthDataSuccessBlock { object, resultData in
                    let tmpResultData = resultData as? [String:Any]
                    let msgPushSwitch = tmpResultData?["message_push_switch"] as! Int
                    self.isMessageNotificationSwitchOn = msgPushSwitch == 1
                    self.pushSwitchView?.isOn = self.isMessageNotificationSwitchOn
                    UserDefaults.standard.set(self.isMessageNotificationSwitchOn, forKey: kXesAppUserAllowNotification)
                } fail: { error, statusCode, errorMsg in
                    self.pushSwitchView?.isOn = UserDefaults.standard.bool(forKey: kXesAppUserAllowNotification)
                    XesAppToastView.showMessage(errorMsg ?? "")
                }
            }
        }
    }
    /// push跳转VC
    private func pushMianBrowserVC(_ url :String) {
        let browser = XesAppMainBrowserVC.init(url: url)
        self.push(toVC: browser, animated: true)
    }
    
    // MARK: 私有方法
    /// 帐号与安全
    private func accountAndSecurityClick() {
        let isGuest:Bool = XesAppUserCenterManager.checkTouristRoleAndShowLogin(fromDict: nil, completion: nil)
        if isGuest {return}
        let ac = XesAppAccountAndSecurityController()
        self.push(toVC: ac, animated: true)
        // Ana
        XesAppAnaManager.trackEventID(kMine_Home_Settiing_Action, eventDict: ["button_name":"账号与安全","user_state":""])
    }
    /// 消息提醒
    @objc private func messageRemindSwitchChange(_ rSwitch: UISwitch) {
        if XesAppUserCenterManager.share().userInfo?.user.stu_id?.count == 0 && XesAppUserCenterManager.isLogined() {
            XesAppUserCenterManager.checkLoginRoleInformationIsCompletion(perfectCompletion: nil)
            return;
        }
        UIDevice.xesApp_userNotificationStatusShowSettingAlert(true) { [weak self] authorized in
            DispatchQueue.main.asyncAfter(deadline: .now()+0.05) {
                rSwitch.setOn(authorized, animated: false)
            }
            if authorized {
                if self?.isMessageNotificationSwitchOn == true {
                    let alertController = UIAlertController(title: "",message: "关闭后将无法及时收到老师的通知和消息".localized(), preferredStyle: .alert)
                    let actionCancle = UIAlertAction(title: "取消".localized(), style: .default) { UIAlertAction in
                        rSwitch.setOn(true, animated: true)
                        XesAppAnaManager.trackEventID(kMine_Home_Settiing_Action, eventDict: ["button_name":"消息提醒","user_state":"open"])
                    }
                    let actionDone = UIAlertAction(title: "确认关闭".localized(), style: .default) { UIAlertAction in
                        self?.postSwitchState(false)
                        XesAppAnaManager.trackEventID(kMine_Home_Settiing_Action, eventDict: ["button_name":"消息提醒","user_state":"close"])
                    }
                    alertController.addAction(actionCancle)
                    alertController.addAction(actionDone)
                    self?.present(alertController, animated: true, completion: nil)
                } else {
                    self?.postSwitchState(rSwitch.isOn)
                    XesAppAnaManager.trackEventID(kMine_Home_Settiing_Action, eventDict: ["button_name":"消息提醒","user_state":"open"])
                }
            }
        }
    }
    /// 消息提醒 - 开关
    private func postSwitchState(_ isOn:Bool) {
        let isOpen = isOn == true ? "1" : "0"
        XesAppLoadingView.show(in: self.view)
        pushSwitchView?.isEnabled = false
        if XesAppUserCenterManager.share().userInfo.user.stu_id.count == 0 {
            XesAppLoadingView.hide(in: self.view)
            return;
        }
        XesAppMainNetworkService.putMsgPushSwicth(toIsOpen: isOpen) { object, resultData in
            XesAppLoadingView.hide(in: self.view)
            self.pushSwitchView?.isEnabled = true
            let tmpResultData = resultData as? [String:Any]
            let msgPushSwitch = tmpResultData?["message_push_switch"] as! Int
            self.isMessageNotificationSwitchOn = msgPushSwitch == 1
            self.pushSwitchView?.isOn = self.isMessageNotificationSwitchOn
            UserDefaults.standard.set(self.isMessageNotificationSwitchOn, forKey: kXesAppUserAllowNotification)
        } fail: { error, statusCode, errorMsg in
            XesAppLoadingView.hide(in: self.view)
            self.pushSwitchView?.isEnabled = true
            self.showErrorToast()
            self.pushSwitchView?.isOn = self.isMessageNotificationSwitchOn
        }
    }
    /// 护眼模式切换
    @objc private func eyeshieldSwitchChange(_ eSwitch :UISwitch) {
        if eSwitch.isOn {
            XesAppCareEyesWindow.sharedInstance().showCareEyeWindow()
        } else {
            XesAppCareEyesWindow.sharedInstance().hideenCareEyeWindow()
        }
        // Ana
        let typeStr = eSwitch.isOn ? "1" : "0"
        let userStateStr = eSwitch.isOn ? "open" : "close"
        XesAppAnaManager.trackEventID(kMine_Setting_EyeshieldMode, eventDict: ["type" : typeStr])
        XesAppAnaManager.trackEventID(kMine_Home_Settiing_Action, eventDict: ["button_name":"护眼模式","user_state":userStateStr])
    }
    /// 同步学习计划至手机日历
    @objc private func calendarSwitchChange(_ cSwitch : UISwitch) {
        if XesAppUserCenterManager.share().userInfo.user.stu_id.count == 0 && XesAppUserCenterManager.isLogined() {
            XesAppUserCenterManager.checkLoginRoleInformationIsCompletion(perfectCompletion: nil)
            return;
        }
        if cSwitch.isOn {
            UIDevice.xesApp_localCalendarAuthorization { granted, firstTime in
                if firstTime {
                    if granted {
                        DispatchQueue.main.asyncAfter(deadline: .now()+0.05) {
                            cSwitch.setOn(false, animated: false)
                        }
                        // 申请授权通过，提醒用户同步日历
                        let message = XesAppAccSDK.isSeniorApp() ? "我们会为您同步学习计划至手机日历中".localized() : "我们会为您同步学习计划至手机日历中，包括您在APP支付、转班、调课等动作".localized()
                        let alert = XesAppAlertController.init(title: "自动同步课表至日历".localized(), message: message, preferredStyle: XesAppAlertControllerStyle.alert)
                        alert.addAction(withTitle: "好".localized(), style: XesAppAlertActionStyle.default) { aAlertController, action in
                            // 开启日历同步
                            XesAppLocalCalendarManager.sharedInstance().setSyncCalendarStatus(true)
                            // 批量同步日历
                            XesAppLocalCalendarManager.sharedInstance().xesApp_syncAllCalendar()
                            cSwitch.setOn(true, animated: true)
                            // Ana埋点
                            XesAppAnaManager.trackEventID(kXes_SyncCalendar_SyncAlert_Click, eventDict: ["status" : "0"])
                        }
                        alert.addAction(withTitle: "不允许".localized(), style: XesAppAlertActionStyle.minor) { aAlertController, action in
                            // 关闭日历同步
                            XesAppLocalCalendarManager.sharedInstance().setSyncCalendarStatus(false)
                            cSwitch.setOn(false, animated: true)
                            // Ana埋点
                            XesAppAnaManager.trackEventID(kXes_SyncCalendar_SyncAlert_Click, eventDict: ["status" : "1"])
                        }
                        alert.showWith(animated: true)
                    } else {
                        // 申请授权未通过，提醒用户如何打开权限
                        let alert = XesAppAlertController.init(title: "如何打开权限".localized(), message: "可在「我的」-「设置」-「同步学习计划至手机日历」开启日历权限".localized(), preferredStyle: XesAppAlertControllerStyle.alert)
                        alert.addAction(withTitle: "我知道了".localized(), style: XesAppAlertActionStyle.default) { aAlertController, action in
                            // Ana埋点
                            XesAppAnaManager.trackEventID(kXes_SyncCalendar_Done_Click)
                        }
                        alert.showWith(animated: true)
                    }
                } else {
                    if granted {
                        // 已开启权限，开启日历同步
                        XesAppLocalCalendarManager.sharedInstance().setSyncCalendarStatus(true)
                        UserDefaults.standard.set("", forKey: "KXesAppSyncAllLocalCalendarDateKey")
                        XesAppLocalCalendarManager.sharedInstance().xesApp_syncAllCalendar()
                        // Ana埋点
                        XesAppAnaManager.trackEventID(kXes_SyncCalendar_Authorization_Click, eventDict: ["status" : "2"])
                    } else {
                        DispatchQueue.main.asyncAfter(deadline: .now()+0.05) {
                            cSwitch.setOn(false, animated: false)
                        }
                        // 未开启权限，提醒用户日历权限未开启
                        let message = "可在「" + XesAppAccSDK.getAppName() + "App」-「权限」中开启日历权限"
                        let alert = XesAppAlertController.init(title: "日历权限未开启".localized(), message: message, preferredStyle: XesAppAlertControllerStyle.alert)
                        alert.addAction(withTitle: "去开启".localized(), style: XesAppAlertActionStyle.default) { aAlertController, action in
                            // 跳转设置页
                            UIDevice.xesApp_openSystemSetting()
                            // Ana埋点
                            XesAppAnaManager.trackEventID(kXes_SyncCalendar_Authorization_Click, eventDict: ["status" : "1"])
                        }
                        alert.addAction(withTitle: "取消".localized(), style: XesAppAlertActionStyle.minor) { aAlertController, action in
                            // Ana埋点
                            XesAppAnaManager.trackEventID(kXes_SyncCalendar_Authorization_Click, eventDict: ["status" : "0"])
                        }
                        alert.showWith(animated: true)
                    }
                }
            }
        } else {
            DispatchQueue.main.asyncAfter(deadline: .now()+0.05) {
                cSwitch.setOn(true, animated: false)
            }
            let message = "清除后，手机日历不会展示" + XesAppAccSDK.getAppName() + "的课程信息"
            let alert = XesAppAlertController.init(title: "是否清除日历中的课程".localized(), message: message, preferredStyle: XesAppAlertControllerStyle.alert)
            alert.addAction(withTitle: "清除".localized(), style: XesAppAlertActionStyle.default) { aAlertController, action in
                // 关闭日历同步
                XesAppLocalCalendarManager.sharedInstance().setSyncCalendarStatus(false)
                // 清除日历
                XesAppLocalCalendarManager.sharedInstance().xesApp_cleanAllCalendar()
                cSwitch.setOn(false, animated: true)
                // Ana埋点
                XesAppAnaManager.trackEventID(kXes_SyncCalendar_Authorization_Click, eventDict: ["status" : "4"])
            }
            alert.addAction(withTitle: "仅不同步".localized(), style: XesAppAlertActionStyle.minor) { aAlertController, action in
                // 关闭日历同步
                XesAppLocalCalendarManager.sharedInstance().setSyncCalendarStatus(false)
                cSwitch.setOn(false, animated: true)
                // Ana埋点
                XesAppAnaManager.trackEventID(kXes_SyncCalendar_Authorization_Click, eventDict: ["status" : "3"])
            }
            alert.showWith(animated: true)
        }
    }
    /// 清理缓存
    private func cacheCleanClick(_ indexPath :IndexPath) {
        let alertController = UIAlertController(title:  "是否要清理图片、视频及文件等本地缓存？清理后可释放更多存储空间。历史消息不会删除，在聊天页面下拉即可再次获取。".localized(),message: nil, preferredStyle: .alert)
        let actionCancle = UIAlertAction(title: "取消".localized(), style: .default) { UIAlertAction in }
        let actionDone = UIAlertAction(title: "确定".localized(), style: .default) { UIAlertAction in
            FileManager.xesApp_clearTempStorage()
            // 清理缓存
            XesAppClassroomCacheCalendarManager.sharedInstance().cleanCalendarListCache {
                // 刷新列表数据展示
                self.calendarListDiskCacheSize = 0;
                self.tableView.reloadRow(at: indexPath, with: UITableView.RowAnimation.none)
            }
        }
        alertController.addAction(actionCancle)
        alertController.addAction(actionDone)
        self.present(alertController, animated: true, completion: nil)
        // Ana埋点
        XesAppAnaManager.trackEventID(kMine_Home_Settiing_Action, eventDict: ["button_name":"清除缓存","user_state":""])
    }
    /// 获取缓存大小
    private func gainCacheSize() ->String {
        var size = FileManager.xesApp_getTempStorageSizeByte()
        size = size + Int64(self.calendarListDiskCacheSize);
        guard let fileSize = FileManager.xesApp_fileSizeUnitTransform(size, outUnitSize: 1024*1024) else { return "" }
        return fileSize
    }
    /// 获取课程列表缓存大小
    private func gainClassListCacheSize() {
        XesAppClassroomCacheCalendarManager.sharedInstance().getDiskCacheSize { cacheSize in
            print("课程列表缓存大小为: \(cacheSize)字节")
            self.calendarListDiskCacheSize = cacheSize;
            self.tableView.reloadData()
        }
    }
    
    /// 切换学员
    private func studentSwitchClick() {
        // Ana
        XesAppAnaManager.trackEventID(kMine_Set_SwitchStudent)
        XesAppAnaManager.trackEventID(kMine_Home_Settiing_Action, eventDict: ["button_name":"切换账号","user_state":""])
        let vc = XesAppMyAccountVC()
        self.push(toVC: vc, animated: true)
    }
    /// 退出登录
    private func logoutClick() {
        // Ana
        XesAppAnaManager.trackEventID(kMine_Set_LoginOut)
        XesAppAnaManager.trackEventID(kMine_Home_Settiing_Action, eventDict: ["button_name":"退出登录","user_state":""])
        
        let alertController = UIAlertController(title: "", message: "是否确认退出".localized(), preferredStyle: .actionSheet)
        let action1 = UIAlertAction(title: "切换学员".localized(), style: .default) { UIAlertAction in
            // Ana埋点
            XesAppAnaManager.trackEventID(kMine_Set_LoginOutAlert, eventDict: ["value" : "切换学员"])
            let vc = XesAppMyAccountVC()
            self.push(toVC: vc, animated: true)
        }
        let action2 = UIAlertAction(title: "确定退出".localized(), style: .default) { UIAlertAction in
            // Ana埋点
            XesAppAnaManager.trackEventID(kMine_Set_LoginOutAlert, eventDict: ["value" : "退出登录"])
            XesAppUserCenterManager.loginOutIsInvalidToken(false, completion: nil, isMock: XesAppNetworkHostManager.share().isMockMode())
        }
        let action3 = UIAlertAction(title: "取消".localized(), style: .default) { UIAlertAction in
            // Ana埋点
            XesAppAnaManager.trackEventID(kMine_Set_LoginOutAlert, eventDict: ["value" : "取消"])
        }
        alertController.addAction(action1)
        alertController.addAction(action2)
        alertController.addAction(action3)
        self.present(alertController, animated: true, completion: nil)
    }
    
    
    // MARK: 埋点
    
    
    // MARK: 懒加载
    lazy var tableView: UITableView = {
        let tableView = UITableView(frame: self.view.bounds, style: UITableView.Style.plain)
        tableView.separatorStyle = UITableViewCell.SeparatorStyle.none
        tableView.register(XesAppSettingTableViewCell.self, forCellReuseIdentifier: kXesAppViewCellId)
        tableView.register(XesAppLogoutTableViewCell.self, forCellReuseIdentifier: kXesAppButtonCellId)
        tableView.tableFooterView = UIView.init(frame: CGRect.init(x: 0, y: 0, width: kXesAppScreenWidth, height: 8))
        tableView.delegate = self
        tableView.dataSource = self
        if #available(iOS 15.0, *) {
            tableView.sectionHeaderTopPadding = 0
        }
        if #available(iOS 11.0, *) {
            tableView.contentInsetAdjustmentBehavior = .never
        }
        return tableView
    }()
    
    // MARK: TALAAutoTrackerProtocol
    public func getTrackCIDName() -> String {
        return "61_052"
    }
}

// MARK: UITableViewDelegate & UITableViewDataSource
extension XesAppSettingViewController: UITableViewDelegate, UITableViewDataSource {
    public func numberOfSections(in tableView: UITableView) -> Int {
        return 1
    }
    
    public func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        return databaseArray.count
    }
    
    public func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: kXesAppViewCellId, for: indexPath)as! XesAppSettingTableViewCell
        let settingType:XesAppSettingCellType = databaseArray[indexPath.row]
        if settingType == .CellTypeOfAccountAndSecurity {
            cell.setMode(.typeOfCellArrow)
            cell.titleLabel.text = String(format: "帐号与安全".localized())
            cell.contentLabel.text = String(format: "修改手机号、密码等".localized())
        } else if settingType == .CellTypeOfMessageNotification {
            cell.setMode(.typeOfCellSwitch)
            cell.titleLabel.text = String(format: "消息提醒".localized())
            pushSwitchView = cell.settingSwitch
            pushSwitchView?.addTarget(self, action: #selector(messageRemindSwitchChange), for: .valueChanged)
            pushSwitchView?.isOn = UserDefaults.standard.bool(forKey: kXesAppUserAllowNotification)
        }else if settingType == .CellTypeOfEyeshield {           /// 护眼模式
            cell.setMode(.typeOfCellSwitch)
            cell.titleLabel.text = String(format: "护眼模式".localized())
            cell.settingSwitch.removeTarget(self, action: nil, for: .valueChanged)
            eyeSwitchView = cell.settingSwitch
            eyeSwitchView?.addTarget(self, action: #selector(eyeshieldSwitchChange), for: .valueChanged)
            eyeSwitchView?.isOn = UserDefaults.standard.bool(forKey: kXesAppUserTurnOnEyeshieldModeUserDefaultsKey)
        }else if settingType == .CellTypeOfChangeLanguage {        /// 语言
            cell.setMode(.typeOfCellArrow)
            cell.titleLabel.text = String(format: "语言".localized())
            var languageStr = "跟随系统"
            if XesAppLanguageManager.xesApp_isUserLanguageSetStyle(XesAppLanguageManagerSetStyle.setSimplifiedChinese) {
                languageStr = "简体中文"
            } else if XesAppLanguageManager.xesApp_isUserLanguageSetStyle(XesAppLanguageManagerSetStyle.setTraditionalHK) {
                languageStr = "繁體中文(香港)"
            }
            cell.contentLabel.text = String(format: languageStr.localized())
        }else if settingType == .CellTypeOfSyncCalendar {           /// 同步学习计划至手机日历
            cell.setMode(.typeOfCellSwitch)
            cell.titleLabel.text = String(format: "同步学习计划至手机日历".localized())
            cell.settingSwitch.removeTarget(self, action: nil, for: .valueChanged)
            calendarSwitchView = cell.settingSwitch
            calendarSwitchView?.addTarget(self, action: #selector(calendarSwitchChange), for: .valueChanged)
            calendarSwitchView?.isOn = XesAppLocalCalendarManager.sharedInstance().getSyncCalendarStatus()
        }else if settingType == .CellTypeOfPrivacy {                /// 隐私
            cell.setMode(.typeOfCellArrow)
            cell.titleLabel.text = String(format: "隐私".localized())
        } else if settingType == .CellTypeOfClearCache {            /// 清理缓存
            cell.setMode(.typeOfCellDefault)
            cell.titleLabel.text = String(format: "清理缓存".localized())
            cell.contentLabel.text = String(format: gainCacheSize().localized())
        } else if settingType == .CellTypeOfUserAgreement {         /// 用户协议
            cell.setMode(.typeOfCellArrow)
            cell.titleLabel.text = String(format: "用户协议".localized())
        }
        else if settingType == .CellTypeOfPlanting {         /// 种树
            cell.setMode(.typeOfCellArrow)
            cell.titleLabel.text = self.optionModel?.name
        }
        
        else if settingType == .CellTypeOfSatisfactionSurvey {    /// 满意度调查
            cell.setMode(.typeOfCellArrow)
            cell.titleLabel.text = String(format: "满意度调查".localized())
        } else if settingType == .CellTypeOfHelpAndFeedback {       /// 帮助与反馈
            cell.setMode(.typeOfCellArrow)
            cell.titleLabel.text = String(format: "帮助与反馈".localized())
        } else if settingType == .CellTypeOfAboutUs {               /// 关于
            cell.setMode(.typeOfCellArrow)
            cell.titleLabel.text = String(format: "关于".localized())
        }else if settingType == .CellTypeOfLogoutAndSwitchStudent { /// 切换学员与退出登录
            cell.removeFromSuperview()
            let buttonCell = tableView.dequeueReusableCell(withIdentifier: kXesAppButtonCellId) as!XesAppLogoutTableViewCell
            buttonCell.switchButtonClosure = { [weak self] r in     /// 切换学员
                self?.studentSwitchClick()
            }
            buttonCell.logoutButtonClosure = { [weak self] r in     /// 退出登录
                self?.logoutClick()
            }
            return buttonCell
        }
        return cell
    }
    
    public func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        let settingType:XesAppSettingCellType = databaseArray[indexPath.row]
        if settingType == .CellTypeOfAccountAndSecurity {        /// 帐号与安全
            accountAndSecurityClick()
        } else if settingType == .CellTypeOfChangeLanguage {     /// 语言
            let vc = XesAppLanguageViewController()
            self.push(toVC: vc, animated: true)
            XesAppAnaManager.trackEventID(kMine_Home_Settiing_Action, eventDict: ["button_name":"语言设置","user_state":""])
        } else if settingType == .CellTypeOfPrivacy {            /// 隐私
            let privacyVC = XesAppPersonalPrivacyViewController()
            self.push(toVC: privacyVC, animated: true)
            XesAppAnaManager.trackEventID(kMine_Home_Settiing_Action, eventDict: ["button_name":"隐私","user_state":""])
        } else if settingType == .CellTypeOfClearCache {         /// 清理缓存
            cacheCleanClick(indexPath)
        } else if settingType == .CellTypeOfPlanting {           /// 种树
            pushMianBrowserVC(self.optionModel!.url)
            XesAppAnaManager.trackEventID(kMine_Home_Settiing_Action, eventDict: ["button_name":"种树功能","user_state":""])
        } else if settingType == .CellTypeOfSatisfactionSurvey { /// 满意度调查
            pushMianBrowserVC(XesAppKitConfig.h5HostString().appending(kXesAppSatisfactionSurveyUrl))
            XesAppAnaManager.trackEventID(kMine_Home_Settiing_Action, eventDict: ["button_name":"满意度调查","user_state":""])
        } else if settingType == .CellTypeOfHelpAndFeedback {    /// 帮助与反馈
            pushMianBrowserVC(XesAppKitConfig.h5HostString().appending(kXesAppHelpAndFeedbackUrl))
            XesAppAnaManager.trackEventID(kMine_Home_Settiing_Action, eventDict: ["button_name":"帮助与反馈","user_state":""])
        } else if settingType == .CellTypeOfAboutUs {            /// 关于
            pushMianBrowserVC(XesAppKitConfig.h5HostString().appending(kXesAppMineSettingAboutUrl))
            XesAppAnaManager.trackEventID(kMine_Home_Settiing_Action, eventDict: ["button_name":"关于","user_state":""])
        }
    }
    
    public func tableView(_ tableView: UITableView, heightForRowAt indexPath: IndexPath) -> CGFloat {
        let settingType:XesAppSettingCellType = databaseArray[indexPath.row]
        if settingType == .CellTypeOfLogoutAndSwitchStudent {
            return 156;
        } else {
            return 56;
        }
    }
    
    
}

