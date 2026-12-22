//
//  XesAppSettingTableViewCell.swift
//  XesAppMain
//
//  Created by WXQ on 2021/11/23.
//

import UIKit
import SnapKit

class XesAppSettingTableViewCell: UITableViewCell {

    @objc public enum XesAppSettingTableViewCellTyle: Int {
        case typeOfCellDefault  // 默认文字
        case typeOfCellSwitch   // 开关
        case typeOfCellArrow    // 箭头和文字
    }
    
    public var cellType : XesAppSettingTableViewCellTyle = .typeOfCellArrow
    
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
        contentView.addSubview(titleLabel)
        contentView.addSubview(contentLabel)
        contentView.addSubview(arrowImageView)
        contentView.addSubview(settingSwitch)
    }
    
    private func addConstraints() {
        titleLabel.snp.makeConstraints { (make) in
            make.left.equalTo(20)
            make.top.bottom.equalTo(0)
            make.width.equalTo(250)
        }
        arrowImageView.snp.makeConstraints { (make) in
            make.width.equalTo(18)
            make.height.equalTo(18)
            make.right.equalTo(contentView).offset(-20)
            make.centerY.equalTo(contentView)
        }
        contentLabel.snp.makeConstraints { (make) in
            make.top.bottom.equalTo(0)
            make.right.equalTo(contentView).offset(-46)
            make.width.equalTo(150)
        }
        settingSwitch.snp.makeConstraints { make in
            make.right.equalTo(contentView).offset(-20)
            make.centerY.equalTo(contentView)
        }
        
    }
    // MARK: 刷新数据
    public func setMode(_ mode:XesAppSettingTableViewCellTyle) {
        contentLabel.snp.remakeConstraints { (make) in
            make.top.bottom.equalTo(0)
            make.right.equalTo(contentView).offset(-46)
            make.width.equalTo(150)
        }
        if mode == .typeOfCellArrow {
            arrowImageView.isHidden = false
            contentLabel.isHidden = false
            settingSwitch.isHidden = true
        } else if mode == .typeOfCellSwitch {
            contentLabel.isHidden = true
            settingSwitch.isHidden = false
            arrowImageView.isHidden = true
        } else {
            arrowImageView.isHidden = true
            contentLabel.isHidden = false
            settingSwitch.isHidden = true
            contentLabel.snp.remakeConstraints { (make) in
                make.top.bottom.equalTo(0)
                make.right.equalTo(contentView).offset(-20)
                make.width.equalTo(150)
            }
        }
    }
    override func prepareForReuse() {
        super.prepareForReuse()
        contentLabel.text = String(format: "")
    }

    // MARK: 懒加载
    public lazy var titleLabel: UILabel = {
        let titleLabel = UILabel.init(frame: CGRect.zero)
        titleLabel.font = UIFont.systemFont(ofSize: 16)
        titleLabel.textColor = UIColor.xesApp_color(with: "#0F1114" ,alpha: 1)
        return titleLabel
    }()
    
    public lazy var contentLabel: UILabel = {
        let contentLabel = UILabel.init(frame: CGRect.zero)
        contentLabel.font = UIFont.systemFont(ofSize: 14)
        contentLabel.textColor = UIColor.xesApp_color(with: "#969CA3" ,alpha: 1)
        contentLabel.textAlignment = NSTextAlignment.right
        return contentLabel
    }()
    
    public lazy var arrowImageView: UIImageView = {
        let arrowImageView = UIImageView.init(frame: CGRect.zero)
        arrowImageView.image = UIImage.localImage(name: "public_arrow_icon_grey")
        return arrowImageView
    }()
    
    public lazy var settingSwitch: UISwitch = {
        let settingSwitch = UISwitch.init(frame: CGRect.zero)
        settingSwitch.onTintColor = UIColor.xesApp_color(with: "#FA9E00" ,alpha: 1)
        return settingSwitch
    }()
    
    required init(coder aDecoder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }
    
    override func awakeFromNib() {
        super.awakeFromNib()
        // Initialization code
    }

    override func setSelected(_ selected: Bool, animated: Bool) {
        super.setSelected(selected, animated: animated)
        // Configure the view for the selected state
    }

}
