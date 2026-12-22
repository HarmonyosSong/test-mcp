//
//  XesAppCrashTestViewController.m
//  TALAPM
//
//  Created by TZ on 2021/1/6.
//

#import "XesAppCrashTestViewController.h"
#import <XesAppUIKit/XesAppMacro.h>
#import <exception>
#import <XesAppKit/XesAppLoggerManager.h>

class MyException: public std::exception
{
public:
    virtual const char* what() const noexcept;
};

const char* MyException::what() const noexcept
{
    return "Something bad happened...";
}

class MyCPPClass
{
public:
    void throwAnException()
    {
        throw MyException();
    }
};

@interface XesAppCrashTestViewController () <UITableViewDelegate,UITableViewDataSource>

@property (nonatomic, strong) UITableView *tableView;
@property (nonatomic, strong) NSArray *dataSource;
@end

@implementation XesAppCrashTestViewController

- (void)viewDidLoad {
    [super viewDidLoad];
    // Do any additional setup after loading the view.
    
    self.title = @"崩溃测试";
    [self configDataSource];
    [self configTableView];
}

- (void)configTableView
{
    _tableView = [[UITableView alloc] initWithFrame:self.view.bounds style:(UITableViewStylePlain)];
    _tableView.backgroundColor = kXesAppColorBackground;
    _tableView.height = kXesAppScreenHeight-kXesAppNavigationHeight;
    _tableView.separatorStyle = UITableViewCellSeparatorStyleNone;
    _tableView.delegate = self;
    _tableView.dataSource = self;
#if __IPHONE_OS_VERSION_MAX_ALLOWED >= 150000 // only Xcode 13+ needs and can compile this
// 仅iOS15.0以上才会执行
    if (@available(iOS 15.0, *)) {
        _tableView.sectionHeaderTopPadding = 0;
    }
#endif
    [self.view addSubview:_tableView];
}

- (void)configDataSource
{
    self.dataSource = @[@"方法不存在",
                        @"数组越界",
                        @"key-value参数异常",
                        @"死循环",
                        @"子线程崩溃",
                        @"Signal Exception",
                        @"NSException",
                        @"CPP To NSException",
                        @"CPP NSException",
                        @"Mach Exception"];
}

- (NSInteger)tableView:(UITableView *)tableView numberOfRowsInSection:(NSInteger)section {
    return self.dataSource.count;
}

- (UITableViewCell *)tableView:(UITableView *)tableView cellForRowAtIndexPath:(NSIndexPath *)indexPath {
    static NSString *identifier = @"cell";
    UITableViewCell *cell = [tableView dequeueReusableCellWithIdentifier:identifier];
    if (!cell) {
        cell = [[UITableViewCell alloc] initWithStyle:UITableViewCellStyleDefault reuseIdentifier:identifier];
    }
    cell.textLabel.text = [self.dataSource objectAtIndex:indexPath.row];
    return cell;
}

- (void)tableView:(UITableView *)tableView didSelectRowAtIndexPath:(NSIndexPath *)indexPath {
    [tableView deselectRowAtIndexPath:indexPath animated:YES];
    
    switch (indexPath.row) {
        case 0: // 方法不存在
        {
            [self performSelector:@selector(testUndefineSelector)];
        }
            break;
        case 1: // 数组越界
        {
            NSArray* test = @[];
            XESAPPLOG(@"object:%@",test[1]);
        }
            break;
        case 2: // key-value参数异常
        {
            id value = nil;
            NSDictionary* dic = @{@"key": value};
            XESAPPLOG(@"object:%@",dic);
        }
            break;
        case 3: // 死循环
        {
            [self testStackOverflow];
        }
            break;
        case 4: // 子线程崩溃
        {
            dispatch_async(dispatch_get_global_queue(0, 0), ^{
                XesAppThreadSetName(@"thread.xesApp.yaoyiya.crashTest");
                NSMutableArray * array = [[NSArray alloc] init];
                [array addObject:array];
            });
        }
            break;
        case 5: // Signal Exception
        {
            raise(SIGBUS);
        }
            break;
        case 6: // NSException
        {
            [NSException raise:@"testcrash" format:@""];
        }
            break;
        case 7: // CPP To NSException
        {
            try {
                [self cppexceptionCrash];
            } catch (const std::exception &e) {
                [NSException raise:@"testcrash" format:@""];
            }
        }
            break;
        case 8: // CPP NSException
        {
            [self cppexceptionCrash];
        }
            break;
        case 9: // Mach Exception
        {
            char* ptr = (char*)-1;
            *ptr = 10;
        }
        default:
            break;
    }
}

- (void)testStackOverflow {
    [self testStackOverflow];
}

- (void)cppexceptionCrash
{
    MyCPPClass instance;
    instance.throwAnException();
}

@end
