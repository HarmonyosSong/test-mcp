//
//  XesAppLogoutTableViewCell.swift
//  XesAppMain
//
//  Created by WXQ on 2021/12/30.
//

import UIKit

class XesAppLogoutTableViewCell: UITableViewCell {

    // MARK: 回调
    public var switchButtonClosure: XesAppPublicParamClosure?
    public var logoutButtonClosure: XesAppPublicParamClosure?
    
    // MARK: 初始化
    override init(style: UITableViewCell.CellStyle, reuseIdentifier: String?) {
        super.init(style: style, reuseIdentifier: reuseIdentifier)
        backgroundColor = UIColor.white
        selectionStyle = UITableViewCell.SelectionStyle.none
        setUpSubViews()
        addConstraints()
    }

    private func setUpSubViews() {
        contentView.backgroundColor = UIColor.clear
        self.backgroundColor = UIColor.clear
        contentView.addSubview(switchButton)
        contentView.addSubview(logoutButton)
    }
    
    private func addConstraints() {
        switchButton.snp.makeConstraints { make in
            make.left.equalTo(20)
            make.right.equalTo(-20)
            make.top.equalTo(24)
            make.height.equalTo(48)
        }
        logoutButton.snp.makeConstraints { make in
            make.left.equalTo(20)
            make.right.equalTo(-20)
            make.top.equalTo(switchButton.snp.bottom).offset(12)
            make.height.equalTo(48)
        }
    }
    
    // MARK: 懒加载
    public lazy var switchButton:UIButton = {
        let switchButton = UIButton.init(type: .custom)
        switchButton.setTitle("切换学员".localized(), for: .normal)
        switchButton.setTitleColor(UIColor.xesApp_color(with: "#565D66", alpha: 1), for: .normal)
        switchButton.backgroundColor = UIColor.xesApp_color(with: "#F3F4F5", alpha: 1)
        switchButton.titleLabel?.font = UIFont.systemFont(ofSize: 16)
        switchButton.layer.masksToBounds = true
        switchButton.layer.cornerRadius = 8
        switchButton.addTarget(self, action: #selector(switchButtonClick), for: .touchUpInside)
        return switchButton
    }()
    
    public lazy var logoutButton:UIButton = {
        let logoutButton = UIButton.init(type: .custom)
        logoutButton.setTitle("退出登录".localized(), for: .normal)
        logoutButton.setTitleColor(UIColor.xesApp_color(with: "#565D66", alpha: 1), for: .normal)
        logoutButton.backgroundColor = UIColor.xesApp_color(with: "#F3F4F5", alpha: 1)
        logoutButton.titleLabel?.font = UIFont.systemFont(ofSize: 16)
        logoutButton.layer.masksToBounds = true
        logoutButton.layer.cornerRadius = 8
        logoutButton.addTarget(self, action: #selector(logoutButtonClick), for: .touchUpInside)
        return logoutButton
    }()
    // MARK: Event Method
    @objc func switchButtonClick() {
        if switchButtonClosure != nil {
            switchButtonClosure!(nil)
        }
    }
    @objc func logoutButtonClick() {
        if logoutButtonClosure != nil {
            logoutButtonClosure!(nil)
        }
    }
    override func awakeFromNib() {
        super.awakeFromNib()
        // Initialization code
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }
    
    override func setSelected(_ selected: Bool, animated: Bool) {
        super.setSelected(selected, animated: animated)

        // Configure the view for the selected state
    }

}
