import datetime
import json
import os
import re
import subprocess
import sys

def git(repo, *args, ok=None):
    p = subprocess.run(['git', '-C', repo, *args], text=True, errors='replace',
                       stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if ok is None:
        if p.returncode != 0:
            raise subprocess.CalledProcessError(p.returncode, p.args, p.stdout, p.stderr)
        return p.stdout
    return p.stdout if p.returncode in ok else ''

def git_show(repo, ref, path):
    try:
        return git(repo, 'show', f'{ref}:{path}')
    except subprocess.CalledProcessError:
        return ''

def lines(s): return s.splitlines()

out = {
    'schema_version': 1,
    'route_table_version': '107',
    'generated_at': datetime.date.today().isoformat(),
    'description': '107 版本多端业务组件/页面路由表（v2）：组件/Pod 为一级路由，页面为二级路由；业务说明取自代码结构、模块文档/索引；页面路由按各端现有静态标记提取。',
    'coverage': {
        'harmony': 'components=107 code-map modules; pages=107 @XESEntry routes',
        'android': 'components=XesApp_Business_Modules 107 tags; pages=Activity/Fragment class inventory where 107 module tag exists (no ARouter URL extraction)',
        'ios': 'components=107 Podfile local pods; business=podspec summary/curated; page routes pending per-pod XESRouter scan',
    },
    'sources': {},
    'apps': [],
    'components': [],
}

PAGE_ALIASES = {
    'SelectCoursePatternPage': ['选课班级列表', '班级列表', '选课列表'],
    'SelectCoursePatternActivity': ['选课班级列表', '班级列表', '选课列表'],
    'XesAppCPCourseClassViewController': ['选课班级列表', '班级列表', '课态优先-班级列表'],
}

# ---------------- HarmonyOS 107 ----------------
hrepo='/Users/tal/Desktop/harmonyOS_suyang/xesapp'
href='7.107.0'
hcommit=git(hrepo,'rev-parse',href+'^{commit}').strip()
out['sources']['harmony']={'repo':'peiyou_xueersi_harmony/xesapp','ref':href,'commit':hcommit}
code_map=json.loads(git_show(hrepo,href,'harness_Engineering/knowledge/code-map.json'))
module_by_path={m['path']:m for m in code_map['modules']}
module_by_name={m['name']:m for m in code_map['modules']}
# map package name to module
pkg_to_module={}
for m in code_map['modules']:
    p=git_show(hrepo,href,f"{m['path']}/oh-package.json5")
    mm=re.search(r'name:\s*["\']([^"\']+)["\']',p)
    if mm: pkg_to_module[mm.group(1)]=m['name']
    pkg_to_module[m['name']]=m['name']

def h_business(name, path, aliases):
    m={
      'XesMine':'我的：个人中心、我的 Tab、账户、设置、学生信息、消息、服务中心、订单/课程入口',
      'XesHomePage':'首页：首页 Tab、首页弹窗、短视频/视频入口',
      'XesCourseCenter':'课程中心：课程列表/详情、选课、调课、搜索、评价、购课',
      'XesStudy':'学习：学习 Tab、课表、课程列表、学习资料、英语学科',
      'XesOrder':'订单与支付：收银台、订单、优惠券、退款、跨报、购物车',
      'XesClassLearn':'课堂学习：班级学习 Tab、答题、错题分享、公开课、点卡',
      'xesLogin':'登录与鉴权：登录、验证码、密码、账号态',
      'xesBusinessComm':'业务公共层：用户中心、网络客户端、公共业务',
      'XesAccSdk':'TAL/账号 SDK 封装',
      'XesNetwork':'基础网络客户端（Axios 封装）',
      'XesRouter':'路由框架与页面跳转',
      'XesUtilTool':'通用工具库',
      'XesWebView':'WebView/H5 容器与 JSBridge',
      'XesMediaModule':'媒体：音视频播放、录音/录屏/相机能力',
      'XesCommonUI':'公共 UI 组件',
      'XesCalendar':'日历/课表与日程',
      'XesAnalytics':'埋点与分析',
      'XesLogService':'日志服务',
      'XesVoicePaasAuth':'语音 PaaS 认证',
      'XesBugGenie':'调试浮球/扫码/Issue 入口',
    }
    base=m.get(name, f'鸿蒙业务组件（{path}）')
    if aliases: base += '；关键词：' + '、'.join(aliases[:12])
    return base

# collect aliases per module
alias_terms={}
for al in code_map.get('aliases',[]):
    for mn in al.get('modules',[]):
        alias_terms.setdefault(mn,[]).extend(al.get('terms',[]))

pages_by_module={m['name']:[] for m in code_map['modules']}
route_lines=git(hrepo,'grep','-n','@XESEntry',href,'--','*.ets').splitlines()
for line in route_lines:
    # ref:path:line:content
    if not line.startswith(href+':'): continue
    rest=line[len(href)+1:]
    try: path, ln, content = rest.split(':',2)
    except ValueError: continue
    mm=re.search(r"@XESEntry\s*\(\s*\{\s*path\s*:\s*['\"]([^'\"]+)['\"]", content)
    if not mm: continue
    route=mm.group(1)
    # find owning module by longest path prefix
    owner=None
    for p,m in sorted(module_by_path.items(), key=lambda kv: -len(kv[0])):
        if path.startswith(p+'/'):
            owner=m['name']; break
    if not owner: continue
    stem=os.path.splitext(os.path.basename(path))[0]
    if 'TabPage' in stem: kind='tab'
    elif 'Dialog' in stem or '/dialog/' in path.lower(): kind='dialog'
    elif stem.endswith('Controller') or stem.endswith('ViewController'): kind='page'
    else: kind='page'
    page_row={'name':stem,'kind':kind,'route':route,'source':f'{path}:{ln}'}
    if stem in PAGE_ALIASES: page_row['aliases']=PAGE_ALIASES[stem]
    pages_by_module[owner].append(page_row)

for m in code_map['modules']:
    pgs=sorted(pages_by_module.get(m['name'],[]), key=lambda x:(x['route'],x['source']))
    out['components'].append({
        'platform':'harmony','name':m['name'],'type':'har','package':next((k for k,v in pkg_to_module.items() if v==m['name'] and k.startswith('@')), None),
        'source_path':m['path'],
        'business':h_business(m['name'],m['path'],alias_terms.get(m['name'],[])),
        'pages':pgs,
    })

# Harmony products/apps and component lists
h_names={'xes':'学而思（手机端）','xesHD':'学而思 HD（平板端）','xueJiaYun':'学家云（手机端）','xueJiaYunHD':'学家云 HD（平板端）'}
for prod in code_map['products']:
    name=prod['name']; p=git_show(hrepo,href,f"{prod['path']}/oh-package.json5")
    deps=re.findall(r'["\'](@xes/[^"\']+)["\']\s*:',p)
    comps=[]
    for d in deps:
        if d in pkg_to_module: comps.append(pkg_to_module[d])
    out['apps'].append({
        'platform':'harmony','app_id':name,'name':h_names.get(name,name),'shell':prod['path'],
        'components':sorted(set(comps)),
    })

# ---------------- Android 107 ----------------
arepo='/Users/tal/Desktop/android_suyang'
xrepo='/Users/tal/Desktop/xuejiayunapp_android'
pprepo='/Users/tal/Desktop/xuejiayunapp_pad_android'
shared='/Users/tal/Desktop/XesApp_Business_Modules'
# app refs
aref='V7.107.0-55474-TEST'; acommit=git(arepo,'rev-parse',aref+'^{commit}').strip()
xref=git(xrepo,'tag','--no-color').splitlines(); xref=sorted([t for t in xref if t.startswith('V7.107')], key=lambda s:[int(n) if n.isdigit() else 0 for n in re.findall(r'\d+',s)])[-1]; xcommit=git(xrepo,'rev-parse',xref+'^{commit}').strip()
pref=sorted([t for t in git(pprepo,'tag','--no-color').splitlines() if t.startswith('V5.107')], key=lambda s:[int(n) if n.isdigit() else 0 for n in re.findall(r'\d+',s)])[-1]; pcommit=git(pprepo,'rev-parse',pref+'^{commit}').strip()
out['sources']['android']={
 'xesApp_Android':{'repo':'peiyou_xueersiapp_XesApp/xesApp_Android','ref':aref,'commit':acommit},
 'xuejiayunapp_android':{'repo':'peiyou_xueersiapp_XesApp/xuejiayunapp_android','ref':xref,'commit':xcommit},
 'xuejiayunapp_pad_android':{'repo':'peiyou_xueersiapp_XesApp/xuejiayunapp_pad_android','ref':pref,'commit':pcommit},
 'XesApp_Pad_Android':{'status':'107_ref_not_found_in_local_clone'},
}
a_business={
 'apphome':'首页/主框架与首页业务模块','course':'课程中心：课程列表/详情、选课、调课','purchase':'购课/支付/收银台/订单','ucenter':'用户中心：学员、账号、地址等','xeslogin':'登录/鉴权','vip':'会员/权益','xesscan':'扫码/扫题','search':'搜索','classgroup':'班级/课程群','commonbusiness':'公共业务','common_ktx':'公共 Kotlin 工具','classroom':'直播/教室','chatroom':'消息/聊天','atc_course':'ATC 课程业务','sobot':'智能客服/机器人','live':'直播','xeslive':'直播','xeslivepull':'直播拉流'
}
# shared module tags
mods=['apphome','atc_course','chatroom','classgroup','classroom','common_ktx','commonbusiness','course','purchase','search','sobot','ucenter','vip','xeslogin','xesscan','live','xeslive','xeslivepull']
for mod in mods:
    tags=[t for t in git(shared,'tag','--no-color').splitlines() if re.match(r'^' + re.escape(mod) + r'-.*V?7\.107\.', t)]
    tags=sorted(tags, key=lambda s:[int(n) if n.isdigit() else 0 for n in re.findall(r'\d+',s)])
    tag=tags[-1] if tags else None
    comp={'platform':'android','name':mod,'type':'android_gradle_module','source_path':f'XesApp_Business_Modules/{mod}','business':a_business.get(mod,f'Android 业务组件（{mod}）'),'pages':[]}
    if tag:
        comp['source_ref']=tag
        comp['source_commit']=git(shared,'rev-parse',tag+'^{commit}').strip()
        # pages from module tree
        names=git(shared,'ls-tree','-r','--name-only',tag).splitlines()
        pages=[]
        for path in names:
            if not path.startswith(mod+'/'): continue
            base=os.path.basename(path)
            m=re.match(r'(.+)(Activity|Fragment)\.(java|kt)$',base)
            if not m: continue
            if '/test/' in path or '/androidTest/' in path: continue
            pname=m.group(1)+m.group(2)
            page_row={'name':pname,'kind':m.group(2).lower(),'source':path}
            if pname in PAGE_ALIASES: page_row['aliases']=PAGE_ALIASES[pname]
            pages.append(page_row)
        # dedupe by name/source
        comp['pages']=sorted({(p['name'],p['kind'],p['source']):p for p in pages}.values(), key=lambda p:(p['name'],p['source']))
    else:
        comp['source_ref']=None
        comp['note']='local clone has no 107 module tag; pages not extracted'
    out['components'].append(comp)

# Android apps component list (simple: shell + shared modules mentioned in settings at app ref)
def parse_settings(repo, ref, extra_shells):
    txt=git_show(repo,ref,'settings.gradle')
    names=set()
    for line in txt.splitlines():
        st=line.strip()
        if st.startswith("include '") or st.startswith("include ':"):
            for n in re.findall(r":([A-Za-z0-9_]+)['\"]", st): names.add(n)
    # add shell names explicitly
    return sorted({n for n in names if not n.startswith('com.')} | set(extra_shells))
# use the app repos' settings for module names
for app_id, repo, ref, name, shells in [
 ('xes_app_android',arepo,aref,'学而思 Android（手机）',['app']),
 ('xuejiayunapp_android',xrepo,xref,'学家云 Android（手机）',['app']),
 ('xuejiayunapp_pad_android',pprepo,pref,'学家云 Android（Pad）',['padapp']),
]:
    comps=parse_settings(repo,ref,shells)
    # keep only module names we have component rows for; add app shell components
    known={c['name'] for c in out['components'] if c['platform']=='android'}
    out['apps'].append({'platform':'android','app_id':app_id,'name':name,'components':[c for c in comps if c in known or c in shells]})
out['apps'].append({'platform':'android','app_id':'xes_app_pad_android','name':'学而思 Android（Pad）','components':[],'note':'107 ref not found in local clone'})

# ---------------- iOS 107 ----------------
ios_repos={
 'xes_app_ios':('/Users/tal/Desktop/ios_suyang/xesApp_iOS','XesApp_v7.107.0_1_20261203','学而思 iOS'),
 'xuejiayun_ios_hd':('/Users/tal/Desktop/ios_suyang/CloudModules/CloudLearning_Main_iOS','XesAppHD_v5.107.0_1_20261203','学家云 iOS（Pad/HD）'),
 'senior_school_ios':('/Users/tal/Desktop/ios_suyang/XesApp_Senior','SeniorSchool_v7.107.0_1_20261203','学而思高中 iOS'),
 'senior_school_hd_ios':('/Users/tal/Desktop/ios_suyang/XesApp_SeniorHD/XesAppSeniorHD','SeniorSchoolHD_v5.107.0_1_20261203','学而思高中 iOS（Pad/HD）'),
}
# pod summaries from working tree (source podspec across all local iOS pod repos)
pod_summary={}
for root,dirs,files in os.walk('/Users/tal/Desktop/ios_suyang'):
    if '.git' in dirs:
        dirs.remove('.git')
    for f in files:
        if not f.endswith('.podspec'): continue
        p=os.path.join(root,f)
        try:
            txt=open(p,errors='replace').read()
        except OSError:
            continue
        nm=re.search(r"s\.name\s*=\s*['\"]([^'\"]+)['\"]",txt)
        sm=re.search(r"s\.summary\s*=\s*['\"]([^'\"]+)['\"]",txt)
        if nm:
            pod_summary.setdefault(nm.group(1), sm.group(1) if sm else '')
for app_id,(repo,ref,name) in ios_repos.items():
    commit=git(repo,'rev-parse',ref+'^{commit}').strip()
    remote=git(repo,'remote','get-url','origin').strip()
    out['sources']['ios_'+app_id]={'repo':remote,'ref':ref,'commit':commit}
proot='/Users/tal/Desktop/ios_suyang/XesAppModules'
# collect pods from Podfile local declarations per app
all_pods={}
for app_id,(repo,ref,name) in ios_repos.items():
    commit=git(repo,'rev-parse',ref+'^{commit}').strip()
    tree=git(repo,'ls-tree','-r','--name-only',commit).splitlines()
    pod_paths=[x for x in tree if x=='Podfile' or x.endswith('/Podfile')]
    pf=git_show(repo,ref,pod_paths[0]) if pod_paths else ''
    pods=set()
    for m in re.finditer(r"pod_cloudlearn_hd\s+['\"]([^'\"]+)['\"]",pf):
        pods.add(m.group(1).split('/')[0] + '_HD')
    for m in re.finditer(r"pod_(?:xesapp|xesappSwift|xes_modules|cloudlearn|other)\s+['\"]([^'\"]+)['\"]",pf):
        pods.add(m.group(1).split('/')[0])
    out['apps'].append({'platform':'ios','app_id':app_id,'name':name,'components':sorted(pods)})
    all_pods[app_id]=pods
# iOS components as pods from union, business from podspec/curated
ios_business={
 'XesAppMain':'学而思 iOS 主业务组件（首页/我的/主框架相关入口）','XesAppSwift':'设置/业务 Swift 组件',
 'XesAppCourseCenter':'课程中心：课程、选课、课程详情','XesAppOrder':'订单与支付','XesAppBusinessService':'业务公共服务',
 'XesAppUserCenter':'用户中心','XesAppMemberShip':'会员/权益','XesAppConfigKit':'配置/网络环境/调试入口',
 'XesAppSocial':'分享功能管理器','XesAppCameraKit':'相机/扫码/媒体采集','XesAppUIKit':'基础 UI 组件',
 'XesAppNetworking':'网络请求封装','XesAppMediator':'模块路由/服务调用（Mediator）','XesAppModuleManager':'模块管理',
 'XesAppJSBridge':'JSBridge','XesAppMultimedia':'音视频库','XesAppControl':'基础控件库','XesAppStorage':'本地存储管理',
 'XesAppTools':'工具类','XesAppWebImage':'图片加载','XesAppAnalytics':'埋点/分析','XesAppCategory':'分类扩展',
 'CloudLearning_BaseLib':'云学习基础库','CloudLearning_StudyMerge':'学习/成长/发现合并业务','CloudLearning_TaskCenter':'任务中心',
 'CloudLearning_Study':'学习业务','CloudLearning_CommonPaper':'学科/作业/口语等通用试卷与学习内容','CloudLearning_GameTask':'游戏化任务',
 'CloudLearning_English':'英语学科：听力/口语/练习/专项学习','CloudLearning_English_HD':'英语学科 HD：听力/口语/练习/专项学习',
 'CloudLearning_Chinese':'语文学科：语文首页/同步学习/阅读/绘本','CloudLearning_Chinese_HD':'语文学科 HD：语文首页/同步学习/阅读/绘本',
 'CloudLearning_CourseLearn':'课堂学习与课程详情','CloudLearning_CourseLearn_HD':'课堂学习与课程详情 HD',
}
def ios_pod_business(pod):
    summary = pod_summary.get(pod) or ''
    if summary.startswith('A short description of'):
        summary = ''
    return (ios_business.get(pod)
            or (ios_business.get(pod[:-3]) if pod.endswith('_HD') else None)
            or summary
            or f'iOS Pod 组件（{pod}）')

for pod in sorted(set().union(*all_pods.values())):
    out['components'].append({
        'platform':'ios','name':pod,'type':'pod',
        'source_path':f'XesAppModules/{pod}',
        'business':ios_pod_business(pod),
        'pages':[],
        'page_coverage':'pending_107_pod_XESRouter_scan',
    })

import json, os, re, subprocess

IOS_ROOT = '/Users/tal/Desktop/ios_suyang'
ANDROID_SHARED = '/Users/tal/Desktop/XesApp_Business_Modules'

data = out

# ---------- iOS pod name -> local repo ----------
pod_repos = {}
for base, dirs, files in os.walk(IOS_ROOT):
    if '.git' in dirs:
        dirs.remove('.git')
    for f in files:
        if not f.endswith('.podspec'):
            continue
        p = os.path.join(base, f)
        try:
            txt = open(p, errors='replace').read()
        except OSError:
            continue
        m = re.search(r"s\.name\s*=\s*['\"]([^'\"]+)['\"]", txt)
        if m:
            pod_repos.setdefault(m.group(1), []).append(base)

app_tag_specs = {
    'xes_app_ios': ('XesApp_v7.107.0_1_20261203', r'^XesApp_v7\.107\.0_'),
    'xuejiayun_ios_hd': ('XesAppHD_v5.107.0_1_20261203', r'^XesAppHD_v5\.107\.0_'),
    'senior_school_ios': ('SeniorSchool_v7.107.0_1_20261203', r'^SeniorSchool_v7\.107\.0_'),
    'senior_school_hd_ios': ('SeniorSchoolHD_v5.107.0_1_20261203', r'^SeniorSchoolHD_v5\.107\.0_'),
}
shell_repos = {
    'xes_app_ios': IOS_ROOT + '/xesApp_iOS',
    'xuejiayun_ios_hd': IOS_ROOT + '/CloudModules/CloudLearning_Main_iOS',
    'senior_school_ios': IOS_ROOT + '/XesApp_Senior',
    'senior_school_hd_ios': IOS_ROOT + '/XesApp_SeniorHD/XesAppSeniorHD',
}

def resolve_tag(repo, exact, pat):
    tags = [t.strip() for t in git(repo, 'tag', '-l').splitlines()]
    if exact in tags:
        return exact
    matches = sorted([t for t in tags if re.match(pat, t)])
    if matches:
        return matches[-1]
    # fallback: any 107 tag in this pod repo (e.g. shared pod only tagged for another app)
    matches = sorted([t for t in tags if re.search(r'_(?:v)?(?:7|5)\.107\.0_', t)])
    return matches[-1] if matches else None

def resolve_objc_consts(text):
    consts = {}
    for m in re.finditer(r'#\s*define\s+([A-Za-z_]\w*)\s+@"([^"]*)"', text):
        consts[m.group(1)] = m.group(2)
    for m in re.finditer(r'NSString\s*\*\s*const\s+([A-Za-z_]\w*)\s*=\s*@"([^"]*)"', text):
        consts[m.group(1)] = m.group(2)
    return consts

def extract_ios_routes(repo, tag):
    # collect string constants defined anywhere in this pod at the tag
    global_consts = {}
    const_lines = git(repo, 'grep', '-n', '-E', r'NSString[[:space:]]*\*[[:space:]]*const[[:space:]]+[A-Za-z_][A-Za-z0-9_]*[[:space:]]*=', tag,
                      '--', '*.h', '*.m', '*.mm', ok=(0, 1))
    for cl in const_lines.splitlines():
        m = re.search(r'NSString\s*\*\s*const\s+([A-Za-z_]\w*)\s*=\s*@"([^"]*)"', cl)
        if m:
            global_consts.setdefault(m.group(1), m.group(2))
    hits = git(repo, '-c', 'core.quotepath=false', 'grep', '-l', '-z', '-E',
               '@XesAppCurrentClassService|XESRouterModel|XesAppMediatorManager', tag,
               '--', '*.m', '*.mm', ok=(0, 1))
    paths = sorted({x.split(':', 1)[1] for x in hits.split('\0') if ':' in x})
    routes = []
    for path in paths:
        txt = git(repo, 'show', f'{tag}:{path}')
        lines = txt.splitlines()
        active_lines = []
        for ln in lines:
            stripped = ln.lstrip()
            active_lines.append('' if stripped.startswith('//') else ln)
        active = '\n'.join(active_lines)
        consts = resolve_objc_consts(active)
        for k, v in global_consts.items():
            consts.setdefault(k, v)
        # @XesAppCurrentClassService(ClassName, "url")
        for m in re.finditer(r'@XesAppCurrentClassService\s*\(\s*([A-Za-z_]\w*)\s*,\s*@?"([^"]+)"', active):
            cls, url = m.group(1), m.group(2)
            line_no = active[:m.start()].count('\n') + 1
            route_row={'name': cls, 'kind': classify_ios_kind(cls), 'route': url,
                       'route_source': 'XesAppCurrentClassService',
                       'source': f'{path}:{line_no}'}
            if cls in PAGE_ALIASES: route_row['aliases']=PAGE_ALIASES[cls]
            routes.append(route_row)
        # XESRouterModel block + registerURLModel
        for m in re.finditer(r'XESRouterModel\s*\*\s*(\w+)\s*=\s*\[\[XESRouterModel alloc\]\s*init\];(.*?)\[\s*XESRouter\s+registerURLModel:\1', active, re.S):
            blk = m.group(2)
            cls_m = re.search(r'\.className\s*=\s*@"([^"]+)"', blk)
            url_m = re.search(r'\.url\s*=\s*(.+?);', blk)
            desc_m = re.search(r'\.describe\s*=\s*@"([^"]*)"', blk)
            if not url_m:
                continue
            raw_url = url_m.group(1).strip()
            url = None
            lit = re.match(r'@"([^"]*)"$', raw_url) or re.match(r'@?"([^"]*)"$', raw_url)
            if lit:
                url = lit.group(1)
            else:
                key = raw_url.split('.')[-1]
                url = consts.get(key)
            if not url:
                url = raw_url
            cls = cls_m.group(1) if cls_m else os.path.splitext(os.path.basename(path))[0]
            line_no = active[:m.start()].count('\n') + 1
            route_row={'name': cls, 'kind': classify_ios_kind(cls), 'route': url,
                       'route_source': 'XESRouterModel',
                       **({'description': desc_m.group(1)} if desc_m else {}),
                       'source': f'{path}:{line_no}'}
            if cls in PAGE_ALIASES: route_row['aliases']=PAGE_ALIASES[cls]
            routes.append(route_row)
        # iOS Mediator 注册：XesAppMediatorManager registerClass:ClassName:InModuleName:
        for m in re.finditer(r'\[\s*XesAppMediatorManager\s+registerClass:\s*\[\s*([A-Za-z_]\w*)\s+class\s*\]\s+ClassName:\s*@"([^"]+)"\s+InModuleName:\s*@"([^"]+)"\s*\]', active):
            cls, class_name, module = m.group(1), m.group(2), m.group(3)
            if not re.search(r'(?:ViewController|Controller|Page|VC)$', cls):
                continue
            line_no = active[:m.start()].count('\n') + 1
            # 优先取注册行上方注释里的 talxesapp URL
            url_match = None
            original_lines = txt.splitlines()
            for idx in range(max(0, line_no - 4), min(len(original_lines), line_no + 1)):
                u = re.search(r'(talxesapp://[^\s;]+)', original_lines[idx])
                if u:
                    url_match = u.group(1).strip('/')
                    break
            route_url = url_match or f'mediator://{module}/{class_name}'
            route_row={'name': cls, 'kind': classify_ios_kind(cls), 'route': route_url,
                       'route_source': 'XesAppMediatorManager',
                       'source': f'{path}:{line_no}'}
            if cls in PAGE_ALIASES: route_row['aliases']=PAGE_ALIASES[cls]
            routes.append(route_row)
    return routes

def classify_ios_kind(cls):
    if 'TabBar' in cls or re.search(r'Tab(?:Page|Controller|VC)$', cls):
        return 'tab'
    return 'page'

# Rebuild iOS app component lists from 107 Podfiles (include pod_other / explicit local pods)
def parse_podfile_pods(repo, ref):
    tree = git(repo, 'ls-tree', '-r', '--name-only', ref).splitlines()
    pod_paths = [x for x in tree if x == 'Podfile' or x.endswith('/Podfile')]
    if not pod_paths:
        return []
    pf = git(repo, 'show', f'{ref}:{pod_paths[0]}')
    pods = set()
    for m in re.finditer(r"pod_cloudlearn_hd\s+['\"]([^'\"]+)['\"]", pf):
        pods.add(m.group(1).split('/')[0] + '_HD')
    for m in re.finditer(r"pod_(?:xesapp|xesappSwift|xes_modules|cloudlearn|other)\s+['\"]([^'\"]+)['\"]", pf):
        pods.add(m.group(1).split('/')[0])
    for m in re.finditer(r"^\s*pod\s+['\"]([^'\"]+)['\"][^\n]*:path\s*=>", pf, re.M):
        pods.add(m.group(1).split('/')[0])
    return sorted(p for p in pods if p in pod_repos)

# scan each app/pod
ios_apps = {a['app_id']: a for a in data['apps'] if a['platform'] == 'ios'}
ios_components = {c['name']: c for c in data['components'] if c['platform'] == 'ios'}
all_scanned_pods = set()
scan_report = {}

for app_id, (exact, pat) in app_tag_specs.items():
    app = ios_apps.get(app_id)
    if not app:
        continue
    src = data['sources'].get('ios_' + app_id, {})
    # locate shell repo dir by ref
    shell_repo = shell_repos.get(app_id)
    if not shell_repo or exact not in git(shell_repo, 'tag', '-l').splitlines():
        continue
    pods = parse_podfile_pods(shell_repo, exact)
    app['components'] = pods
    scan_report[app_id] = {'ref': exact, 'pods': len(pods), 'scanned_pods': 0, 'routes': 0, 'missing_tag': []}
    for pod in pods:
        all_scanned_pods.add(pod)
        comp = ios_components.get(pod)
        if comp is None:
            comp = {'platform': 'ios', 'name': pod, 'type': 'pod',
                    'source_path': f'XesAppModules/{pod}', 'business': ios_pod_business(pod), 'pages': []}
            data['components'].append(comp)
            ios_components[pod] = comp
        # find candidate repo + tag
        chosen = None
        for base in pod_repos.get(pod, []):
            tag = resolve_tag(base, exact, pat)
            if tag:
                chosen = (base, tag)
                break
        if not chosen:
            scan_report[app_id]['missing_tag'].append(pod)
            continue
        base, tag = chosen
        scan_report[app_id]['scanned_pods'] += 1
        found = extract_ios_routes(base, tag)
        scan_report[app_id]['routes'] += len(found)
        comp.setdefault('pages', [])
        for r in found:
            page = dict(r)
            page['app_id'] = app_id
            page['source_ref'] = tag
            comp['pages'].append(page)

# drop iOS component rows that are not actually referenced by any app Podfile
active_ios_names = set()
for a in ios_apps.values():
    active_ios_names.update(a.get('components', []))
data['components'] = [c for c in data['components'] if c['platform'] != 'ios' or c['name'] in active_ios_names]
ios_components = {c['name']: c for c in data['components'] if c['platform'] == 'ios'}

# dedupe & sort iOS pages
for comp in ios_components.values():
    seen = set()
    pages = []
    for p in comp.get('pages', []):
        key = (p.get('app_id'), p.get('name'), p.get('route'), p.get('source'))
        if key in seen:
            continue
        seen.add(key)
        pages.append(p)
    pages.sort(key=lambda p: (str(p.get('app_id')), str(p.get('route')), str(p.get('name')), str(p.get('source'))))
    comp['pages'] = pages
    if not pages:
        comp['page_coverage'] = 'no_explicit_XESRouter_registration_found_in_107_tag'
    else:
        comp.pop('page_coverage', None)

# ---------- Android: add ARouter route per Activity/Fragment ----------
def parse_arouter_paths(text):
    # parse nested `object Name { ... const val KEY[: String] = "value" ... }`
    consts = {}
    stack = []
    lines = text.splitlines()
    i = 0
    while i < len(lines):
        ln = lines[i]
        m_obj = re.match(r'\s*object\s+([A-Za-z_]\w*)\s*\{', ln)
        if m_obj:
            stack.append(m_obj.group(1))
            i += 1
            continue
        # track closing braces roughly by count
        m_const = re.match(r'\s*(?:const\s+)?val\s+([A-Za-z_]\w*)(?:\s*:\s*String)?\s*=\s*(?:"([^"]*)"|$)', ln)
        if m_const:
            key = m_const.group(1)
            val = m_const.group(2)
            if val is None:
                # value on next line
                for j in range(i + 1, min(i + 3, len(lines))):
                    mm = re.match(r'\s*"([^"]*)"\s*$', lines[j])
                    if mm:
                        val = mm.group(1)
                        break
            if val is not None:
                path = 'ARouterPath.' + '.'.join(stack + [key])
                consts[path] = val
                consts['.'.join(stack + [key])] = val
        opens = ln.count('{'); closes = ln.count('}')
        if m_obj:
            # object may close on same line? unlikely
            pass
        else:
            for _ in range(closes):
                if stack:
                    stack.pop()
            for _ in range(opens):
                # ignore inner blocks
                pass
        i += 1
    return consts

def scan_android_module(mod, tag):
    # route annotations in module files
    hits = git(ANDROID_SHARED, 'grep', '-n', '-E', '@Route\\s*\\(', tag,
               '--', f'{mod}/*.kt', f'{mod}/*.java')
    if not hits:
        hits = git(ANDROID_SHARED, 'grep', '-n', '-E', '@Route\\s*\\(', tag,
                   '--', f'{mod}/**/*.kt', f'{mod}/**/*.java')
    routes_by_path = {}
    # simpler: get tree names and grep all via git grep pathspec doesn't support ** reliably; use tree + per-module grep
    all_hits = git(ANDROID_SHARED, 'grep', '-n', '-E', '@Route\\s*\\(', tag, '--', '*.kt', '*.java')
    for line in all_hits.splitlines():
        # ref:path:line:content
        parts = line.split(':', 3)
        if len(parts) < 4:
            continue
        path, lno, content = parts[1], parts[2], parts[3]
        if not path.startswith(mod + '/'):
            continue
        m = re.search(r'@Route\s*\(\s*path\s*=\s*(?:"([^"]+)"|([A-Za-z0-9_.]+))', content)
        if m:
            routes_by_path[path] = {'route': m.group(1), 'route_ref': m.group(2), 'line': int(lno)}
    return routes_by_path

# cache ARouterPath constants per tag
const_cache = {}
for comp in [c for c in data['components'] if c['platform'] == 'android']:
    tag = comp.get('source_ref')
    if not tag or not comp.get('pages'):
        if comp.get('source_ref') is None:
            comp['note'] = 'no 107 tag in local shared clone; module not active in 107 settings.gradle (commented out) or legacy'
        continue
    if tag not in const_cache:
        ap = git(ANDROID_SHARED, 'show', f'{tag}:common_ktx/src/main/java/com/tal/xes/app/common/ktx/constant/ARouterPath.kt', ok=(0,))
        const_cache[tag] = parse_arouter_paths(ap) if ap else {}
    consts = const_cache[tag]
    routes_by_path = scan_android_module(comp['name'], tag)
    for page in comp['pages']:
        info = routes_by_path.get(page['source'])
        if not info:
            continue
        route = info['route']
        ref = info['route_ref']
        if not route and ref:
            route = consts.get(ref) or consts.get('ARouterPath.' + ref.replace('ARouterPath.', ''))
        if route:
            page['route'] = route
            page['route_source'] = 'ARouter @Route'
            page['route_line'] = info['line']
        elif ref:
            page['route_ref'] = ref
            page['route_source'] = 'ARouter @Route (unresolved constant)'
    comp['source_ref'] = tag

# coverage & sources notes
data['coverage']['android'] = ('components=XesApp_Business_Modules 107 tags (14 active modules; 4 legacy commented out in settings.gradle); '
                               'pages=Activity/Fragment class inventory + ARouter @Route path where resolvable')
data['coverage']['ios'] = ('components=107 Podfile local pods (incl. pod_other/pod_cloudlearn/explicit :path); '
                           'pages=@XesAppCurrentClassService + XESRouterModel registerURLModel scanned from each Pod 107 tag per app variant')
data['sources']['android']['XesApp_Pad_Android'] = {
    'status': 'local_clone_has_no_tags_fetched',
    'note': 'git ls-remote origin shows V5.107.0-* tags; fetch tags to extract pages',
}
# add ios pod source refs summary
data['sources']['ios_pod_scan'] = scan_report



# ---------- 跨 App 页面去重 ----------
for c in data['components']:
    if c['platform'] != 'ios':
        continue
    groups = {}
    for pg in c.get('pages', []):
        key = (pg.get('name'), pg.get('route'), pg.get('source'), pg.get('route_source'), pg.get('description'))
        g = groups.setdefault(key, {
            'name': pg.get('name'), 'kind': pg.get('kind'), 'route': pg.get('route'),
            'route_source': pg.get('route_source'), 'source': pg.get('source'),
            'apps': [], 'source_refs': {},
        })
        if 'description' in pg:
            g['description'] = pg.get('description')
        if 'aliases' in pg:
            g['aliases'] = pg.get('aliases')
        app = pg.get('app_id')
        if app and app not in g['apps']:
            g['apps'].append(app)
        if app and pg.get('source_ref'):
            g['source_refs'][app] = pg.get('source_ref')
    pages = []
    for g in groups.values():
        g['apps'] = sorted(g['apps'])
        pages.append(g)
    pages.sort(key=lambda p: (str(p.get('route')), str(p.get('name')), str(p.get('source'))))
    c['pages'] = pages

data['coverage']['android'] = (
    'components=XesApp_Business_Modules 107 tags (14 active modules; 4 legacy commented out in settings.gradle); '
    'pages=Activity/Fragment class inventory (229) + ARouter @Route path where resolvable '
    '(106; remaining pages may use Intent/scheme/explicit navigation)'
)
data['coverage']['ios'] = (
    'components=107 Podfile local pods (incl. pod_cloudlearn_hd _HD pods, pod_other, explicit :path local pods); '
    'pages=@XesAppCurrentClassService + XESRouterModel registerURLModel scanned from each Pod 107 tag per app variant; '
    'identical page route across app variants is one page row with apps[]'
)
data['coverage']['harmony'] = 'components=107 code-map modules; pages=107 @XESEntry routes'

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MODULES_DIR = os.path.join(REPO_ROOT, 'route-tables', 'modules')


# ---------- Module / Capability Ontology ----------
def _plain_json_value(value):
    """把 PyYAML 可能返回的 date/datetime 等转换成 JSON 友好的基础类型。"""
    if isinstance(value, dict):
        return {k: _plain_json_value(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_plain_json_value(v) for v in value]
    if isinstance(value, (datetime.date, datetime.datetime)):
        return value.isoformat()
    return value


def load_yaml_file(path):
    """读取单个 YAML：优先 PyYAML，不可用或解析失败时回退 Ruby 转 JSON。"""
    try:
        import yaml  # type: ignore
    except ImportError:
        yaml = None
    if yaml is not None:
        try:
            with open(path, encoding='utf-8') as f:
                return _plain_json_value(yaml.safe_load(f))
        except Exception as py_err:  # PyYAML 解析失败时再尝试 Ruby
            pyyaml_error = py_err
    else:
        pyyaml_error = None
    proc = subprocess.run(
        [
            'ruby', '-ryaml', '-rjson', '-e',
            'print JSON.generate(YAML.safe_load(File.read(ARGV[0]), aliases: true))',
            path,
        ],
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    if proc.returncode != 0:
        detail = proc.stderr.strip() or (str(pyyaml_error) if pyyaml_error else '未知解析错误')
        raise ValueError(detail)
    return json.loads(proc.stdout)


def load_module_ontology(data, modules_dir, repo_root):
    """扫描 route-tables/modules/*.yaml，校验引用后合并到 data['modules']。

    校验失败（schema 缺字段、重复 id、YAML 解析失败）直接抛 ValueError；
    组件/页面引用不存在则记录到该模块的 unresolved_components / unresolved_pages，
    同时打印 warning 到 stderr，不静默丢弃。
    """
    modules = []
    component_module_ids = {}
    stats = {
        'modules': 0,
        'unresolved_components': 0,
        'unresolved_pages': 0,
        'source_files': [],
    }
    if not os.path.isdir(modules_dir):
        yaml_files = []
    else:
        yaml_files = sorted(
            f for f in os.listdir(modules_dir)
            if f.endswith('.yaml') and f != 'README.md'
        )

    # 当前生成结果中可用的组件与页面索引
    components_by_platform = {}
    component_pages = {}
    for comp in data.get('components', []):
        platform = comp.get('platform')
        name = comp.get('name')
        components_by_platform.setdefault(platform, set()).add(name)
        page_names = set()
        for page in comp.get('pages', []) or []:
            pname = page.get('name')
            if isinstance(pname, str) and pname:
                page_names.add(pname)
        component_pages[(platform, name)] = page_names

    def warn(message):
        print(f'warning: {message}', file=sys.stderr)

    seen_ids = {}
    for filename in yaml_files:
        path = os.path.join(modules_dir, filename)
        rel = os.path.relpath(path, repo_root).replace(os.sep, '/')
        try:
            doc = load_yaml_file(path)
        except Exception as exc:
            raise ValueError(f'{rel}: 无法解析 YAML: {exc}')
        if not isinstance(doc, dict):
            raise ValueError(f'{rel}: 顶层必须是 dict，且包含 module')
        module = doc.get('module')
        if not isinstance(module, dict):
            raise ValueError(f'{rel}: 缺少 module dict')
        module_id = module.get('id')
        if not isinstance(module_id, str) or not module_id.strip():
            raise ValueError(f'{rel}: module.id 必须为非空字符串')
        module_name = module.get('name')
        if not isinstance(module_name, str) or not module_name.strip():
            raise ValueError(f'{rel}: module.name 必须为非空字符串')
        aliases = module.get('aliases')
        if (not isinstance(aliases, list) or not aliases
                or any(not isinstance(a, str) or not a.strip() for a in aliases)):
            raise ValueError(f'{rel}: module.aliases 必须为非空字符串列表')
        platforms = module.get('platforms')
        if not isinstance(platforms, dict):
            raise ValueError(f'{rel}: module.platforms 必须为 dict')
        if module_id in seen_ids:
            raise ValueError(f'{rel}: module.id 重复: {module_id}（已由 {seen_ids[module_id]} 定义）')
        seen_ids[module_id] = rel

        entry = dict(module)
        entry['source_file'] = rel
        unresolved_components = []
        unresolved_pages = []
        for platform in sorted(platforms):
            pdata = platforms[platform]
            if not isinstance(pdata, dict):
                raise ValueError(f'{rel}: module.platforms.{platform} 必须为 dict')
            components = pdata.get('components', [])
            if components is None:
                components = []
            if not isinstance(components, list):
                raise ValueError(f'{rel}: module.platforms.{platform}.components 必须为 list')
            known_components = components_by_platform.get(platform, set())
            for comp_name in components:
                if not isinstance(comp_name, str) or not comp_name.strip():
                    raise ValueError(f'{rel}: module.platforms.{platform}.components 含非法组件名')
                if comp_name not in known_components:
                    unresolved_components.append({'platform': platform, 'component': comp_name})
                else:
                    component_module_ids.setdefault((platform, comp_name), set()).add(module_id)

            pages = pdata.get('pages', [])
            if pages is None:
                pages = []
            if not isinstance(pages, list):
                raise ValueError(f'{rel}: module.platforms.{platform}.pages 必须为 list')
            for page in pages:
                if not isinstance(page, dict):
                    raise ValueError(f'{rel}: module.platforms.{platform}.pages 项必须为 dict')
                page_name = page.get('name')
                page_component = page.get('component')
                if page_component is not None and not isinstance(page_component, str):
                    page_component = str(page_component)
                if not isinstance(page_name, str) or not page_name.strip():
                    unresolved_pages.append({
                        'platform': platform,
                        'component': page_component,
                        'name': None,
                        'reason': 'page_name_missing',
                    })
                    continue
                if page_component and page_component not in known_components:
                    unresolved_pages.append({
                        'platform': platform,
                        'component': page_component,
                        'name': page_name,
                        'reason': 'component_not_found',
                    })
                    continue
                if page_component:
                    if page_name in component_pages.get((platform, page_component), set()):
                        component_module_ids.setdefault((platform, page_component), set()).add(module_id)
                    else:
                        row = {
                            'platform': platform,
                            'component': page_component,
                            'name': page_name,
                            'reason': 'page_not_found_in_component',
                        }
                        found_in = sorted(
                            c for c in known_components
                            if page_name in component_pages.get((platform, c), set())
                        )
                        if found_in:
                            row['found_in_components'] = found_in
                        unresolved_pages.append(row)
                else:
                    found_in = sorted(
                        c for c in known_components
                        if page_name in component_pages.get((platform, c), set())
                    )
                    if found_in:
                        for comp_name in found_in:
                            component_module_ids.setdefault((platform, comp_name), set()).add(module_id)
                    else:
                        unresolved_pages.append({
                            'platform': platform,
                            'component': None,
                            'name': page_name,
                            'reason': 'page_not_found',
                        })

        if unresolved_components:
            unresolved_components.sort(key=lambda r: (r['platform'], r['component']))
            entry['unresolved_components'] = unresolved_components
            for row in unresolved_components:
                warn(f'module {module_id} ({rel}) 引用不存在的组件 {row["platform"]}/{row["component"]}')
            stats['unresolved_components'] += len(unresolved_components)
        if unresolved_pages:
            unresolved_pages.sort(key=lambda r: (
                r['platform'], r.get('component') or '', r.get('name') or '', r['reason']))
            entry['unresolved_pages'] = unresolved_pages
            for row in unresolved_pages:
                detail = f'{row["platform"]}/{row.get("component") or "?"}/{row.get("name") or "?"}'
                warn(f'module {module_id} ({rel}) 页面未在当前路由表找到: {detail} ({row["reason"]})')
            stats['unresolved_pages'] += len(unresolved_pages)

        modules.append(entry)
        stats['source_files'].append(rel)

    modules.sort(key=lambda m: m['id'])
    data['modules'] = modules
    # 在对应组件上回填 module_ids（稳定排序）；只在有引用时添加，不破坏原有字段
    for comp in data.get('components', []):
        ids = sorted(component_module_ids.get((comp.get('platform'), comp.get('name')), set()))
        if ids:
            comp['module_ids'] = ids

    stats['modules'] = len(modules)
    data['description'] = (
        '107 版本多端业务组件/页面路由表（v2）：组件/Pod 为一级路由，页面为二级路由；'
        '业务说明取自代码结构、模块文档/索引；页面路由按各端现有静态标记提取；'
        '并合并 route-tables/modules/*.yaml 的模块/能力 ontology（modules）。'
    )
    data['coverage']['modules'] = (
        f"modules={stats['modules']} from route-tables/modules/*.yaml "
        f"(module/capability ontology; unresolved_components={stats['unresolved_components']}, "
        f"unresolved_pages={stats['unresolved_pages']})"
    )
    return stats


module_ontology_stats = load_module_ontology(data, MODULES_DIR, REPO_ROOT)
out_path = os.path.join(REPO_ROOT, 'route-tables', 'current.yaml')
json_path = None
if __name__ == '__main__':
    import argparse, sys
    ap = argparse.ArgumentParser(description='生成 107 多端组件/页面路由表')
    ap.add_argument('--output', '-o', default=out_path, help='YAML 输出路径（默认仓库根目录 route-tables/current.yaml）')
    ap.add_argument('--json-output', default=None, help='可选：同时保存中间 JSON')
    args = ap.parse_args()
    out_path = args.output
    json_path = args.json_output
    if json_path:
        json.dump(data, open(json_path, 'w'), ensure_ascii=False, indent=2)
    try:
        import yaml
        text = yaml.safe_dump(data, allow_unicode=True, sort_keys=False, default_flow_style=False)
        if not text.startswith('---'):
            text = '---\n' + text
    except ImportError:
        import subprocess, tempfile
        with tempfile.NamedTemporaryFile('w', suffix='.json', delete=False) as tf:
            json.dump(data, tf, ensure_ascii=False)
            tmp = tf.name
        text = subprocess.check_output(
            ['ruby', '-ryaml', '-rjson', '-e', f'print YAML.dump(JSON.parse(File.read({tmp!r})))'],
            text=True)
    open(out_path, 'w').write(text)
    pages = sum(len(c.get('pages', [])) for c in data['components'])
    print('apps', len(data['apps']), 'components', len(data['components']), 'pages', pages,
          'ios', sum(len(c.get('pages', [])) for c in data['components'] if c['platform'] == 'ios'),
          'android_routed', sum(1 for c in data['components'] if c['platform'] == 'android' for p in c.get('pages', []) if p.get('route')),
          'modules', module_ontology_stats.get('modules', 0),
          'unresolved_components', module_ontology_stats.get('unresolved_components', 0),
          'unresolved_pages', module_ontology_stats.get('unresolved_pages', 0))
