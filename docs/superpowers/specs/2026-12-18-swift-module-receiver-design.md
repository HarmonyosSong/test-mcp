# Swift 同源集模块模型与显式实例 receiver 导航设计

> **方案 1、修订设计与实施计划已获主审核通过，本节点尚未开始产品实现。** 本轮审核直接修正了 extension 默认访问级别和实施前冻结顺序，后续按修订后的计划执行。

## 1. 目标与非目标

### 1.1 本节点目标

在现有 Swift 后端上增加有限、保守的跨文件导航能力：

1. 明确并实现**同源集内保守模块模型**：把一次导航请求看到的 Swift 文件作为封闭候选集合，只在该集合内证明声明和 receiver 类型；不读取项目构建配置，不把模块名猜成目录。
2. 为具有**明确类型证据**的实例 receiver 建立 `receiver.method(...)` 调用边，覆盖 outbound 与 inbound。
3. outbound、inbound 和 `depth=2` 共用同一份项目级 Swift AST 边集合，不分别写两套解析逻辑。
4. 对模块冲突、模块限定类型、receiver 歧义、未知成员、可见性、重载和解析预算不足保守拒绝，并在导航结果中记录稳定的未解析原因。
5. 保留既有 `self.method(...)` 同 owner/simple-extension 行为，同时修复“重载方法名导致其方法体不被当作 caller 扫描”的现存限制，使真实样本中的 `cell.setMode(...)` 能被发现。
6. 使用已标记的固定 Swift 源码建立回归集和文本/内置索引同预算配对记录；所有文件均按“已使用源码”记录历史，明确**不是独立 holdout**。
7. 将确定目标与虚方法候选分开建模、分开统计；虚方法候选不得计入确定命中。

### 1.2 明确非目标

本节点不实现：

- Xcode target、SPM target、CocoaPods module 映射或模块依赖图解析；
- 读取 `Package.swift`、`.xcodeproj`、`.xcworkspace`、Podfile 等项目配置来推断模块；
- `import Foundation` 等外部模块的符号解析、SDK/JDK/系统框架字节码或头文件解析；
- 从目录路径、文件名或 `import` 文本猜测模块归属；
- 通用 Swift 类型推断：不推导未标注局部变量的初始化表达式类型，不处理 `as?`、`if let`/`guard let` 类型收窄、泛型实参、元组、闭包返回类型、`some`/`any` 或 typealias；
- 类型名静态 receiver `Type.method()` 的新解析能力（本节点新增的是实例 receiver；类型名 receiver 不新增边，也不伪装为实例调用）；
- 继承成员查找、protocol witness 解析、动态派发证明或枚举子类覆盖；
- 外部模块或缺失源码文件的“尽可能猜测”解析。

## 2. 已选方案与取舍

### 方案 1（采用）：同源集内的保守模块模型

本节点把一次 `contents` 中的 Swift 文件视为一个封闭的**同源候选集合**。在集合内，同简单名且唯一的顶层具体 nominal 类型可作为 receiver 的静态类型来源；简单同 owner extension 贡献成员。模块限定类型和显式 import 类型不解析，遇到竞争或无法证明时直接拒绝并记录原因。

真实固定快照中 `let cell = ... as! XesAppSettingTableViewCell` 后接 `cell.setMode(...)` 的跨文件调用，能够在该模型下被明确覆盖；同时不要求猜测真实 Xcode target 边界。

代价：同源集合是**未验证假设**，不等于编译器看到的目标模块；跨模块源码导航仍不支持。每条 Swift 边和诊断都带 `module_scope="same_source_set_assumption"`，响应 scope 文案明确说明该假设。

### 方案 2（不采用）：显式 module manifest

额外定义模块名到源码目录或文件的映射，使 `import Module`、`Module.Type` 和跨模块声明可解析。能力更完整，但需要设计生产侧配置来源、manifest 维护、模块冲突和缺失映射语义。现有固定快照没有可靠且已冻结的 module manifest，本节点不承担该基础设施。

### 被否决的捷径

按目录名、包名或 `import` 文本直接映射模块不可靠。固定快照 `XesAppSettingViewController.swift` 本身包含 `import XesAppMain`，说明模块名与目录/文件关系不能靠字符串猜测；本设计不做这种推断。

## 3. 同源集合假设与 module/import 边界

### 3.1 同源集合定义

- 一次导航请求传给内置索引的 `contents` 中所有 `.swift` 文件，构成该请求的**同源候选集合**。
- 一个 Swift 声明只有在同源集合内被成功 AST 解析并满足唯一性时，才能作为类型或成员证据。
- 不要求源码位于同一目录，也不检查文件是否真的属于同一编译目标；这是**同源集假设**，不是编译期证明。
- 同源集合之外的文件一概视为不可见：类型或成员不在集合内时按未知处理，不读取快照外文件补全。
- 固定快照、响应 scope、边字段、未解析诊断和配对报告都必须显式写出这一限制，不能把结果描述成完整 Swift module 语义。

### 3.2 类型声明解析

类型解析只接受以下**顶层具体 nominal 声明**：

- `class_declaration`
- `struct_declaration`
- `enum_declaration`
- `actor_declaration`

规则：

1. 简单类型名 `Cell` 在同源集合的全部已解析顶层声明中必须唯一；唯一时得到该类型及其同 owner 简单 extension。
2. 同简单名出现两个或更多顶层具体声明（无论文件、顺序、重复声明）时，记为 `module_conflict`，不建边。
3. 同简单名同时存在 concrete declaration 与 protocol/typealias 等声明时，同样保守拒绝，记为 `module_conflict` 或 `unsupported_type_syntax`（按 AST 具体节点选择，测试矩阵固定具体期望）。
4. 类型声明所在的 owner body、成员方法和属性只在成功解析的文件中生效；声明文件解析失败或预算不足时不得当作“没有声明”。
5. 嵌套类型不进入可解析 receiver 类型表；调用作用域内若可见嵌套/局部类型遮蔽同名顶层类型，保守拒绝，不把 import 或顶层类型误连到嵌套类型。

### 3.3 import 声明与显式 import 类型

所有 `import_declaration` 都会被 AST 读取，但本节点**不把 import 模块映射到源码集合**：

| 情况 | 行为 |
| --- | --- |
| `import Foundation` / `import UIKit` / `import SnapKit` 等普通模块 import | 记录为外部依赖；不解析该模块导出符号；不否决同源集合内唯一本地类型的解析。外部模块可能提供的同名符号不在本节点可证明范围内，结果仍带同源集假设标记。 |
| `@testable import Foo` | 同上；不因为 `@testable` 就解析 `Foo` 的源码。 |
| `import struct Foo.Cell` / `import class Foo.Cell` 等显式类型 import | 不解析导入目标。若本地无同名类型，receiver 类型记为 `imported_type_unresolved`；若本地也有同名类型，视为名称竞争，记为 `module_conflict` 并不建边。 |
| `let x: Foo.Cell` / `expr as! Foo.Cell` 等模块限定类型 | 不尝试把 `Foo` 当成目录或兼容包；记为 `module_qualified_type_unresolved`，不建边。 |
| `extension Foo.Cell` 等模块限定/嵌套限定 extension | 不把它当作根类型 `Cell` 的 extension；沿用现有保守规则不作为根类型声明来源，必要时形成竞争阻断；诊断使用 `module_qualified_type_unresolved`。 |
| `typealias Cell = ...` | 不解析别名展开；若作用域内出现同名 typealias，记为 `unsupported_type_syntax` 或 `module_conflict`，保守不建边。 |

`import` 本身不会创建任何跨文件边。所有 Swift 边和诊断都携带：

```json
"module_scope": "same_source_set_assumption"
```

### 3.4 同源集合内同名冲突

以下任一情况都记为 `module_conflict` 并拒绝建边：

- 同源集合内两个或更多文件声明同简单名顶层具体类型；
- 同一文件重复声明同简单名顶层具体类型；
- 简单名同时被本地顶层声明和显式 import 类型声明占用；
- 同 owner 出现竞争的具体声明（与现有 Swift 重复 concrete type 保护一致）。

多个简单 extension 的同一成员名冲突不属于类型模块冲突，仍由成员歧义 `ambiguous_member` 处理。

## 4. 实例 receiver 的类型证据与作用域

### 4.1 支持的 receiver 语法形态

新增实例 receiver 调用仅支持：

- 简单标识符 receiver：`cell.setMode(...)`；
- 简单标识符后接可选链/强制解包后缀：`cell?.setMode(...)`、`cell!.setMode(...)`；
- 既有 `self.method(...)` 继续由 Swift self 边处理（不再扩展到 `self.field.method()`）。

以下形态不支持，记录 `unsupported_receiver_shape`（若可识别为调用候选）或不产生候选：

- `self.field.method()`；
- `factory().method()`、链式返回调用 `a.b().method()`；
- 下标 `items[0].method()`、元组成员、闭包立即调用结果；
- 括号表达式 `(expr as! Cell).method()`；
- 类型名静态 receiver `Cell.method()`（本节点不新增该能力；既有行为保持不扩展）。

### 4.2 支持的明确类型证据

receiver 标识符必须解析到一个最近词法可见声明，且该声明具有以下**语法上明确的类型证据**：

| 证据形式 | 示例 | 说明 |
| --- | --- | --- |
| 函数参数显式类型 | `func f(_ cell: Cell)` / `func f(cell: Cell)` | 参数声明类型直接作为 receiver 类型 |
| 局部绑定显式类型 | `let cell: Cell = ...` / `var cell: Cell` | 仅看 `type_annotation` |
| 当前 owner 的属性显式类型 | `var cell: Cell`，方法内裸调用 `cell.write()` | 属性可来自具体类型 body 或同 owner 简单 extension；同名属性冲突阻断 |
| 强制类型转换 | `let cell = make() as! Cell` | 仅支持 `as!` 表达式直接作为绑定的 initializer；不展开运行时检查 |
| 顶层可选包装的显式类型 | `let cell: Cell?` + `cell?.write()`；`Cell!` 同理 | 只剥离语法上的一层 `?`/`!`，不推断内部类型 |

不支持的类型证据：

- 初始化表达式推断：`let cell = Cell()`、`let cell = factory()`、`let cell = array[0]` 无显式 annotation，不推断，记为 `missing_type_evidence`；
- `as?`、`if let`、`guard let` 等需要可选流分析或控制流收窄的写法，记为 `unsupported_type_evidence`；
- 泛型 `Box<Cell>`、集合、元组、闭包、`some`/`any`、协议组合、typealias 等，记为 `unsupported_type_syntax`；
- receiver 类型是 protocol 时，不解析 protocol witness 或动态派发，记为 `protocol_receiver_unsupported`；
- 类型名不在同源集合且不是显式导入绑定，记为 `unknown_receiver_type`。

### 4.3 词法遮蔽与最近绑定规则

解析 receiver 标识符时按词法从内到外查找：

1. 当前方法/闭包作用域内、调用位置之前可见的最近局部声明，包括：
   - `let`/`var` 局部绑定（含显式类型或无类型）；
   - `for-in` 迭代模式绑定（如 `for cell in others`）；
   - `catch` 模式绑定（如 `catch let cell`、`catch let cell as Cell`）；
   - `switch` case 模式绑定（如 `case let cell`、`case let cell as Cell`）；
   - 闭包捕获列表绑定（如 `{ [cell = other] in ... }`、`[cell]`、`[weak cell]`、`[unowned cell]`）。
2. 外层函数参数、外层闭包参数/捕获列表；
3. 当前 owner（具体类型及同 owner 简单 extension）的同名属性；
4. 都没有时，不把未知标识符当类型名，记为 `unknown_receiver`。

规则：

- 上述任何绑定只要在词法上可见，就必须先作为**遮蔽绑定**参与查找，即使它的类型不受支持；找到最近绑定后立即停止，**禁止回退**到外层同名参数、局部变量、属性或类型名。
- 对 `for-in`、`catch`/`switch` 模式绑定和闭包捕获列表绑定，本节点不进行任何类型推断：不推断集合元素类型、scrutinee 类型、pattern cast 类型、捕获初始化表达式类型，也不假定捕获列表继承外层变量的类型。它们不能提供受支持的明确类型证据：
  - 标准无受支持类型证据形式（`for cell in others`、`catch let cell`、`case let cell`、`[cell = other]`、`[cell]`、`[weak cell]`、`[unowned cell]`）记为 `missing_type_evidence`；
  - 含类型模式/cast 但本节点不解析的形式（`catch let cell as Cell`、`case let cell as Cell` 等）记为 `unsupported_type_evidence`；
  - 捕获列表即使初始化器写 `as! Cell`（如 `[cell = other as! Cell]`）也不推断，记为 `missing_type_evidence`。
- 局部 `let`/`var` 只有在显式类型或受支持的 `as!` 绑定时才可用；无显式类型时同样阻断，不回退外层。
- 这些绑定的作用域按 Swift 词法范围结束：`for-in` 绑定仅循环体可见，`catch` 绑定仅 catch 体可见，`switch` 绑定仅对应 case 体可见，捕获列表绑定仅闭包体可见；作用域结束后外层合法带类型绑定可重新解析。闭包没有同名捕获列表/参数时，仍可捕获外层已标注绑定作为类型证据，但闭包内任何上述遮蔽都先阻断。
- 上述规则同时作用于 inbound caller 与 outbound callee 两条方向：阻塞作用域内的接收调用在两个方向都不得建边，并在 `navigation.unresolved` 记录调用位置与稳定 reason。
- `self.method(...)` 既有规则保持不变；捕获列表对普通标识符 receiver 的遮蔽规则不改变既有 self 行为（`[weak self]` 不在本节点扩展或重新定义）。
- 调用表达位于嵌套局部函数或嵌套类型中时沿用保守规则，不把外层 receiver 边错误归到内层；仅当前方法直接作用域及其闭包捕获按词法解析。
- 多个局部声明在相同位置作用域竞争时，保守拒绝（`missing_type_evidence` 或 `ambiguous_receiver`，测试矩阵固定）。

### 4.4 类型解析与成员匹配

对已得到明确类型证据的 receiver：

1. 在同源集合解析简单类型名，应用第 3 节的模块冲突和 import 规则。
2. 在目标类型及同 owner 简单 extension 中查找同名成员方法：
   - 目标必须唯一；同名重载（不论参数标签/数量）记为 `ambiguous_member`，不进行完整重载选择；
   - 同名 property 与 method 同时存在，或只有同名 callable property 时，记为 `property_conflict`/`ambiguous_member`，不将 property 当方法；
   - 没有直接声明，或只有继承/外部成员的可能时，记为 `unknown_or_inherited_member`，不解析父类继承成员；
   - 静态方法通过实例 receiver 调用时，记为 `static_instance_mismatch`。
3. 有效可见性检查（必须同时检查**成员自身、所属 extension、目标具体类型**三层）：
   - 先确定成员访问级别。成员显式修饰符优先，成员未显式标注时采用所属 extension 的默认访问级别，普通声明默认 `internal`。随后检查目标具体类型自身的可见性，成员与目标类型都必须允许调用。
   - `private` 成员：仅允许目标与调用者同文件且同 owner（具体类型或同 owner 简单 extension）；跨文件或同文件不同 owner 拒绝。
   - `fileprivate` 成员：仅允许同文件。
   - `private` 类型（顶层声明）：跨文件所有成员一律拒绝；同文件可按文件作用域使用，但仍受成员/extension 限制。`fileprivate` 类型：仅同文件可用，跨文件所有成员拒绝。
   - 顶层 `private extension` 中未显式标注访问级别的成员，其文件内可见性为 `fileprivate`，允许同文件其他 owner 调用，跨文件拒绝。`fileprivate extension` 中未显式标注的成员同样仅限同文件。成员若显式写 `private`，仍按成员的同文件、同 owner 规则检查。
   - extension 修饰符设置成员的默认访问级别。成员显式写更宽修饰符时，不能仅凭 extension 修饰符拒绝调用。例如 `private extension Cell { internal func write() {} }` 在目标类型可见时允许跨文件访问，编译器会给出访问级别冲突警告，仍可通过类型检查。
   - 成员为 `internal`/`public`/`open` 且目标类型可见时，在同源集合假设下允许跨文件。extension 默认级别为 `fileprivate` 的成员，不得作为 `private` 方法获得确定边分类。
   - 继承的未知可见性不做猜测。
   - 上述类型、extension 或成员可见性拒绝**统一记录 `inaccessible_member`**；inbound 和 outbound 都执行同一检查，不得因某一方向可访问而放宽另一方向。
4. 条件编译/编译器指令：
   - 候选 Swift 文件存在 directive（如 `#if`）时，沿用现有保守策略，不从该文件产生 Swift 边，并记录 `conditional_compilation_unsupported`；
   - 不再扩展预处理条件求值。
5. 解析失败和预算：
   - 候选文件 AST 解析失败时，`scan.parse_errors` 必须增加，不产生该文件的边，也不能将缺失声明解释成不存在竞争；
   - 共享 parse budget 耗尽时，`scan.limited=true`；未解析的潜在类型/成员竞争必须阻断边，未解析调用候选不得当作安全的不存在证明。

### 4.5 重载 caller 与 callee 的唯一性分离

现有 `_swift_calls` 把“目标方法名唯一”和“可扫描 caller 方法”绑在同一个 `unique` 表里，导致重载方法名的方法体不被扫描。固定样本的 `XesAppSettingViewController` 中 `tableView(_:cellForRowAt:)` 属于多个同名 `tableView` 重载，方法体内包含目标 `cell.setMode(...)`，因此本节点必须明确分离：

- **caller 扫描**：所有成功解析的 concrete/extension 方法声明都作为 caller 候选，方法名重载不影响扫描其方法体；
- **callee 选择**：按 receiver 类型查找目标成员时仍要求名字唯一；重载目标继续保守拒绝；
- 重载 caller 自身仍可在导航结果中作为 `caller_path`/`caller_qn` 出现，但其 qn 可能与其他重载共享；不新增重载 qn 或完整重载解析。
- 两个相同名字的方法之间调用仍按唯一性规则处理，不把重载 caller 的边错误合并到某个同名目标。

## 5. 派发分类、字段与评分口径

### 5.1 边字段

所有 Swift 边保留既有字段并增加：

```json
{
  "binding": "swift_instance_receiver",
  "module_scope": "same_source_set_assumption",
  "receiver": "cell",
  "receiver_type": "XesAppSettingTableViewCell",
  "call_byte_column": 13
}
```

- 既有 self 边保留 `binding="swift_self_candidate"`（不破坏已有测试/调用方），并同样带 `module_scope`。
- 确定边不写 `resolution`/`dispatch`（与 Java 约定一致）。
- 可能被覆盖的实例方法写：

```json
"resolution": "lexical_candidate",
"dispatch": "virtual_candidate"
```

### 5.2 确定目标与虚方法候选的判定

| 目标声明/owner | 分类 |
| --- | --- |
| `struct` / `enum` / `actor` 的实例方法 | 确定（不可通过继承覆盖） |
| `class` 的 `final` 方法，或 `final class` 的实例方法 | 确定 |
| `class` 的 `private` 方法（不可见子类，按不可覆盖处理） | 确定 |
| `static` 方法（只出现在 self 既有规则或未来不超过当前范围时；类型名 receiver 本节点不新增） | 确定 |
| `class` 的非 `final`、非 `private` 实例方法（含 `override`、默认 internal/public/open、class extension 成员） | 虚方法候选 |

不实现完整 Swift 动态派发：不判断 `@objc dynamic`、protocol witness、子类 override 集合或运行时实际接收者。虚方法候选表示“编译期按静态类型找到的词法目标，运行时可能被覆盖”；它不能标记为确定命中。

固定真实样本的 `XesAppSettingTableViewCell` 是非 `final` class，`public func setMode` 非 `final`/非 `private`，因此真实 `cell.setMode` 调用归入**虚方法候选**，不是确定目标。`XesAppSettingViewController.prepareData`、`updateSwitchState`、`showErrorToast` 等 `private` 方法经 self 调用归入确定目标；`self.push` 未在本类/extension 直接声明，属于 `unknown_or_inherited_member` 屏障。

### 5.3 未解析诊断输出

导航结果新增独立的 `navigation.unresolved` 列表，不把未解析项放进 `callees`/`locations`：

```json
{
  "unresolved": [
    {
      "caller_path": "path/To/File.swift",
      "call_line": 74,
      "caller_qn": "...",
      "callee_name": "prepareData",
      "reason": "unsupported_bare_call",
      "binding": "swift_unqualified",
      "receiver": null,
      "receiver_type": null,
      "module_scope": "same_source_set_assumption"
    }
  ],
  "unresolved_limited": false
}
```

原因枚举（稳定字符串）：

| reason | 含义 |
| --- | --- |
| `module_conflict` | 同源集合内同名顶层声明冲突，或本地声明与显式 import 类型冲突 |
| `module_qualified_type_unresolved` | 类型或 extension 使用了 `Module.Type` 等模块限定形式 |
| `imported_type_unresolved` | 未限定类型名依赖显式 import 且本地无声明，无法解析导入类型 |
| `unknown_receiver_type` | 简单类型名不在同源集合，且无匹配显式导入类型 |
| `unknown_receiver` | receiver 标识符没有局部、参数或 owner 属性绑定 |
| `unsupported_type_syntax` | 泛型、元组、闭包、`some`/`any`、typealias 等不支持类型语法 |
| `protocol_receiver_unsupported` | receiver 静态类型是 protocol，未做动态派发分析 |
| `missing_type_evidence` | 最近绑定没有显式标注、cast 或可支持类型证据 |
| `unsupported_type_evidence` | `as?`、`if let`、`guard let` 等未支持的证据形式 |
| `unsupported_receiver_shape` | `self.field.method()`、链式调用、下标等不支持 receiver 形态 |
| `unsupported_bare_call` | 裸函数调用（如 `prepareData()`）不在本节点支持范围 |
| `ambiguous_member` | 目标类型/extension 中同名方法重载或成员不唯一 |
| `property_conflict` | 同名 property 与 method/调用冲突，或不可证实可调用成员 |
| `unknown_or_inherited_member` | 目标类型未直接声明该成员，可能来自未知继承或外部 |
| `static_instance_mismatch` | 实例 receiver 匹配到 static 成员，或 self 静态上下文不匹配 |
| `inaccessible_member` | 成员、所属 extension 或目标类型的 private/fileprivate 有效可见性不允许调用（跨文件或跨 owner 均统一使用此 reason） |
| `conditional_compilation_unsupported` | 候选文件含条件编译等 directive，保守不建边 |

诊断生成范围与上限：

- **inbound**：只记录名为 `target.name`、但解析失败的候选调用（含裸调用、self、简单 receiver），避免把无关调用混入答案。
- **outbound**：记录 outbound frontier 方法中解析失败的简单 receiver 调用、self 调用和裸调用；深度 2 时按 frontier 合并。
- **both**：取两者并集。
- 按 `(caller_path, call_line, callee_name, reason, binding, receiver)` 排序去重；最多返回 20 条；超出设置 `unresolved_limited=true`。诊断不改变 `scan.limited`（预算完整性仍只看 `scan.limited`/`parse_errors`），但每条诊断携带 `scan_incomplete` 布尔值，标注扫描是否不完整。
- 同一调用存在多个候选冲突时只记录一条稳定的阻断原因；不返回猜测目标。

### 5.4 配对评测评分口径

固定源码只用于回归，不声称独立 holdout。每个金标调用必须带 `classification`，只能为 `deterministic` 或 `virtual_candidate`；金标未解析调用必须带 `expected_reason`。问题文件只含目标、方向、深度等，不含答案。

对每个问题分别评分：

1. **确定目标**：
   - 内置索引

     命中要求同时满足：金标 `classification=deterministic`；返回候选的 `direction`、`call_site`、`callee_name`、目标声明位置匹配；返回候选不带 `dispatch=virtual_candidate`（确定边无 dispatch 字段）。
   - 若返回候选带 `virtual_candidate`，记为 `classification_mismatch`，不计入确定命中，也不计入虚方法命中。
   - 文本检索没有派发分类，其匹配只记为“金标确定调用点检索命中”，单独标注，不冒充内置索引的派发一致性。
2. **虚方法候选**：
   - 内置索引

     命中要求同时满足：金标 `classification=virtual_candidate`；调用点、方向、`callee_name`、目标声明匹配；返回候选同时带 `resolution=lexical_candidate` 与 `dispatch=virtual_candidate`。
   - 若内置索引把该调用返回为无 dispatch 的确定边，记为 `false_deterministic`（分类错误），不计虚方法命中，也不得计入确定命中。
   - 文本检索的匹配只记为“金标虚方法调用点检索命中”，不声称文本已经判定虚派发。
3. **未解析屏障**：
   - 内置索引若在屏障调用点产生任何 `callees`/`locations` 边（无论确定还是虚方法），记为 `resolved_despite_barrier`；
   - 若未产生边，且 `navigation.unresolved` 在相同 `caller_path`/`call_line`/`callee_name` 上记录 `expected_reason`，记为 `reason_hit`；
   - 未产生边但未记录任何诊断记为 `not_returned`；记录原因不一致记为 `reason_mismatch`；
   - 文本检索只有词法候选 `resolution=lexical_candidate`，记为 `lexical_or_unresolved_candidate`，不算作已解析边，也不冒充分类命中。
4. **候选数量与回读**：
   - 所有返回的调用候选、声明候选、caller declaration 目标行都必须有源码回读回执；
   - 报告未标注候选数；文本存在词法噪音时不计算整体精确率，内置索引报告分类一致命中率和未标注候选数。
5. **预算与完整性**：
   - 文本与内置使用同一固定源码临时副本、同一问题集、同一 direction/depth、同一预算；
   - 运行前后校验冻结副本和临时副本哈希；任一路未完成或源码变化时，该题不计完成，不得拿部分结果比较。

## 6. 后端结构与共享边集合

### 6.1 新模块边界

新增 `mcp_server/src/harmony_repo_mcp/swift_index.py`，集中实现 Swift 项目级解析：

- 读取 `contents` 中 `.swift` 文件，使用共享 `snapshot_parser` 的 `parse(path)`（复用 parse cache、文件数/字节预算、`parse_errors` 和 `limited`）；
- 建立同源集顶层类型、extension 成员、方法、属性、import 声明和 directive 索引；
- 提供统一入口，返回本次实际解析出的 Swift 定义、调用边和未解析诊断，例如：

```python
def swift_project_calls(contents, parse, project, target, direction, depth):
    ...
    return edges, definitions, unresolved
```

具体内部数据结构由实现决定，但必须满足：

- outbound、inbound、depth=2 的边来自同一项目边集合；
- 现有 `_swift_calls`/`builtin_index.py` 的图遍历不再为 Swift 写第二套方向逻辑；
- 现有 Swift 符号 qn 格式、`swift_self_candidate` binding 和 outline 行为保持兼容；
- 类型与成员解析只读成功 AST；原始文本扫描只用于候选文件调度，不得单独作为连边证据；
- 无关 Swift 文件不因存在而消耗 parse 预算（保留并扩展现有 90 个无关文件测试）；
- 所有新边带 `module_scope="same_source_set_assumption"`；未解析诊断只附加于 Swift 导航结果，不改变其他语言返回字段。

### 6.2 候选调度与预算

- 通过原始字节中的类型名、extension 名、目标 owner/方法名和调用候选做有界调度，定位可能相关的 Swift 文件；
- 对同源集合内同名类型和 extension 的潜在竞争，调度不能只取第一个匹配文件；预算内无法解析的竞争文件必须导致保守拒绝并设置 `scan.limited=true`；
- 目标方法所在文件、候选 caller 文件、receiver 类型声明文件按明确排序加载；若 `parse` 返回 `None`，区分预算不足/解析失败并保留 `scan` 证据；
- depth=2 只扩展相邻符号所需的候选文件，不解析整个仓库所有 Swift 文件。

### 6.3 现有调用方兼容性

- 既有 Swift `self` 边继续可用；`self` 调用在非 `final` class 方法上新增虚方法候选标记（属于本节点统一分类的结果）；
- 现有 Swift 测试中只断言 `binding`/qn/行的行为保持；需要新增断言覆盖分类字段；
- 已验收的 Java、Objective-C、Kotlin 行为不回滚，其他语言测试继续通过；
- 导航 scope 文案更新为：Swift 只在同源集假设下解析唯一 simple type、显式类型 receiver 和 simple self/extension 候选，不解析 import/SDK/module 图或动态派发。

## 7. 固定 Swift 回归集与真实配对协议

### 7.1 固定源码

固定来源：`peiyou_xueersiapp_XesAppModuleiOS/XesAppMainCode`，完整 commit：

`fb589b1ed0086f9cf06e3febe4b1e79d061b042f`

固定范围：该 commit 快照中 `XesAppMain` 的全部 11 个 `.swift` 文件。冻结目录拟为：

`experiments/code_index/swift-regression-2026-12-18/`

manifest 记录：

- 仓库名、完整 commit、原始 ref（`0.4.91`）及快照来源元数据；
- 每个文件的相对路径、SHA-256、行数和冻结副本；
- `used_in_development=true` 及实际历史：这些文件已用于 2026-12-16 Swift snapshot audit 和 2026-12-17 Swift extension navigation audit；因此只能称**固定版本回归集**，不能称独立 holdout；
- manifest 自身 SHA-256，以及问题/标签文件绑定哈希。

已核对固定快照的 11 个文件 SHA-256 清单（冻结时写入 manifest）：

- `XesAppMain/XesAppMain/Swift/Common/String+ex.swift` — `e7553d38737d4bb08f7da18b0f3442bf1729205b3a7ea6f85622076eee06917b`
- `XesAppMain/XesAppMain/Swift/Common/UIButton+ex.swift` — `032e9057b16ad1f3bce82c2a464b1ea09df0afc69cc52fb6b4eb3c4ed98bbe3e`
- `XesAppMain/XesAppMain/Swift/Common/UIColor+ex.swift` — `9ebb9d4fc849f1f102dfe07d05bb792846d4c4ef26b88462bb4236120477a3e9`
- `XesAppMain/XesAppMain/Swift/Common/UIImage+ex.swift` — `bdbb049b2fdaedb145df92121bf3656b65409962fc848bb5b83c2ebf7a0900c3`
- `XesAppMain/XesAppMain/Swift/Common/UILabel+ex.swift` — `7bdcfc5821e4de2bfc5e4e7c94862417c8da586a542a359ed064542c964d81ad`
- `XesAppMain/XesAppMain/Swift/Common/UIView+ex.swift` — `d36421cb19f3230ee4e982203b7661a8083d7b43dd4656026f1e7ec62b8057a3`
- `XesAppMain/XesAppMain/Swift/Common/XesAppMain.swift` — `24396395add58a58e8346e606d85d5c58c8957c5682a7aedac5b2f7080b2c7af`
- `XesAppMain/XesAppMain/Swift/Common/XesAppMainCommon.swift` — `2b5c0921d442edcf77ecbea4555e753a358e5f70ae3990603919a9df1c947ef6`
- `XesAppMain/XesAppMain/Swift/Setup/XesAppLogoutTableViewCell.swift` — `d4cd0259c79832a4f491ffd33d25f6b67b0a94b2d3af5dbaac96ac946f3d341a`
- `XesAppMain/XesAppMain/Swift/Setup/XesAppSettingTableViewCell.swift` — `9372e4972827ff8186db0461dda701510e5657cbb997853f06138ed693e60f3f`
- `XesAppMain/XesAppMain/Swift/Setup/XesAppSettingViewController.swift` — `8e30c088f84401a87ede699643dc62c1da137d1979544032e8d3f3dfb72146ee`

### 7.2 已核实真实样本与计数勘误

在固定快照的 `XesAppSettingViewController.swift` 中，`cell` 由第 530 行强制转换得到明确类型，随后 `cell.setMode(...)` 实际有 **12 处**调用：

`533, 537, 543, 550, 560, 567, 570, 574, 578, 583, 586, 589`

此前对话中口头写的“11 处”少计一处；本设计以固定源码实际 12 处为回归标签候选。若需要只取 11 处，请在批准设计时明确排除哪一行。

固定源码中的真实模块/import 边界：

- 多个文件包含 `import Foundation`、`import UIKit`、`import SnapKit`；
- `XesAppSettingViewController.swift` 包含 `import XesAppMain`，但它同时位于 XesAppMain 源码快照；正好说明不能根据 import 文本猜模块；
- 固定 11 文件内没有可作为正例的 `Module.Type` 模块限定调用，也没有可解析的同名模块冲突；这些形态由合成 fixture 自动化测试覆盖，报告需明确真实回归集未覆盖它们。

### 7.3 固定问题与金标设计

问题文件只保存 target、direction、depth 与定位信息，不保存答案；标签单独保存并绑定 SHA-256。拟固定以下问题（实现前冻结后不再改标签，除非记录修正历史并保留旧原始数据）：

| 问题 ID | 目标（文件:声明） | direction/depth | 金标预期 |
| --- | --- | --- | --- |
| `swift-cell-setmode-in` | `XesAppSettingViewController` 调用的 `XesAppSettingTableViewCell.setMode`（`.../XesAppSettingTableViewCell.swift:62`） | inbound / 1 | 12 处 `cell.setMode` 调用；全部 `virtual_candidate`；0 个确定目标 |
| `swift-networkrequest-out` | `XesAppSettingViewController.networkRequest`（`.../XesAppSettingViewController.swift:110`） | outbound / 1 | `self.prepareData()` 2 处（调用行 120、124）；`prepareData` 是 private，均为 `deterministic` |
| `swift-preparedata-in` | `XesAppSettingViewController.prepareData`（`.../XesAppSettingViewController.swift:134`） | inbound / 1 | `self.prepareData()` 2 处（120、124）为 `deterministic`；裸 `prepareData()`（行 74）为未解析屏障，`expected_reason=unsupported_bare_call` |
| `swift-updateswitch-in` | `XesAppSettingViewController.updateSwitchState`（`.../XesAppSettingViewController.swift:216`） | inbound / 1 | `self.updateSwitchState()` 1 处（104），`deterministic` |
| `swift-push-unknown-out` | `XesAppSettingViewController.pushMianBrowserVC`（`.../XesAppSettingViewController.swift:241`） | outbound / 1 | 无已解析调用；`self.push(toVC:...)`（243）为未解析屏障，`expected_reason=unknown_or_inherited_member` |
| `swift-setupsubviews-out` | `XesAppSettingViewController.setUpSubviews`（`.../XesAppSettingViewController.swift:91`） | outbound / 1 | 无已解析调用；`view.addSubview(...)`（92）为 `unknown_receiver`，`tableView.snp.makeConstraints`（93）为 `unsupported_receiver_shape`（链式成员访问，不在简单实例 receiver 范围） |

说明：

- `tableView(_:cellForRowAt:)` 在固定文件中属于重载方法名，当前 outline 不将其暴露为唯一 qn target；但其方法体中的 12 处 `cell.setMode` 必须作为 inbound caller 被扫描，这正是第 4.5 节要修复的 caller/callee 唯一性分离。
- 金标只声明本节点承诺的支持边界内的调用；裸函数调用、类型名静态 receiver 等不属于正例能力，按未解析项或不计分限制说明，不伪装成已支持。

### 7.4 文本策略与内置策略配对

- 两种方法使用同一份 11 文件临时副本、按固定问题顺序交替执行、相同 problems 和预算。
- 预算固定沿用 Java 评测协议：每题每方法最多 32 次工具调用、20 页源码读取、60,000 canonical-JSON token、90 秒；tokenizer 固定 `tiktoken==0.12.0` / `o200k_base`；token 只是工具请求/响应 canonical JSON 计量，不是模型账单 token。
- 文本策略：只使用文件名/内容搜索和源码页读取，不调用内置索引符号/trace；inbound 搜索声明与字面调用候选，outbound 读取目标方法体并做有界词法 receiver 调用候选提取；候选标记 `resolution=lexical_candidate`，不给出 `dispatch=virtual_candidate`；所有返回调用点/声明/caller declaration 行都读取并保留回执。
- 内置策略：符号/outline 定位、按问题 direction/depth 调 trace；对所有返回的确定/候选调用点、声明点和 caller declaration 做源码回读；记录 `navigation.unresolved` 及原因。
- 每次运行前后核验原始冻结副本、临时副本和清单哈希；保存 `raw-text.json`、`raw-builtin.json`、`run-config.json`、`scores.json`、`REPORT.md`；任一路不完整或源码变动时不得发布为完整对比。
- 报告必须包含：确定命中、虚方法候选命中、分类错误、未解析原因命中/屏障误连、未标注候选数、源码回读覆盖、工具调用/页/token/耗时；文本列标注“金标类别调用点检索”，内置列标注“派发分类一致命中”。

## 8. 自动化测试矩阵

以下矩阵是实施前必须逐项落为测试的验收项。测试文件建议：

- 主要 Swift 后端/项目解析测试：`mcp_server/tests/test_swift_backend.py` 及新增聚焦测试；
- 既有 Swift 回归：`mcp_server/tests/test_swift_backend.py`、`test_native_index_review.py`；
- 配对协议单测：`experiments/code_index/tests/test_swift_r2_eval.py`（新文件）；
- 真实固定回归：新冻结目录与独立 runner/scorer；不修改 Java/Kotlin 原始产物。

### 8.1 模块与 import 边界

| ID | 输入/场景 | 操作与断言 | 期望 |
| --- | --- | --- | --- |
| SW-MOD-01 | 两个文件：`Cell.swift` 声明 `class Cell { func write() {} }`，`Use.swift` 同源集合显式参数 `func run(cell: Cell) { cell.write() }` | outbound/inbound trace 与边字段 | 建边，`binding=swift_instance_receiver`，带 `module_scope=same_source_set_assumption`，双向一致 |
| SW-MOD-02 | 加 `import Foundation` / `import UIKit` 到 caller，仍只有本地 `Cell` 声明 | 解析类型与双向 trace | 仍按本地唯一类型建边；不解析外部模块，边仍带同源集标记 |
| SW-MOD-03 | caller 使用 `let view: UIView`，同源集合无 `UIView` 声明，只有 `import UIKit` | 调用 `view.addSubview(...)` | 不建边；诊断 `unknown_receiver_type`（并注明 import 未映射） |
| SW-MOD-04 | `let cell: Foo.Cell = ...; cell.write()`，`Foo` 不是可证明本地嵌套类型 | 解析 receiver 类型 | 不建边；诊断 `module_qualified_type_unresolved` |
| SW-MOD-05 | `let cell = make() as! Foo.Cell; cell.write()` | 解析 cast 类型 | 不建边；诊断 `module_qualified_type_unresolved` |
| SW-MOD-06 | `import struct Foo.Cell` 且同源集合另有顶层 `class Cell` | 解析 `Cell` receiver | 不建边；诊断 `module_conflict`，两个方向均无 edge |
| SW-MOD-07 | `import struct Foo.Cell`，本地无 `Cell` 声明 | 解析 `let cell: Cell` | 不建边；诊断 `imported_type_unresolved`（不解析 import） |
| SW-MOD-08 | 两个文件均顶层声明 `class Cell` 同简单名 | 解析 `Cell` receiver | 不建边；诊断 `module_conflict`；`scan` 可用时不得只取首个声明 |
| SW-MOD-09 | 同文件重复 concrete `struct Cell`，或 concrete 与 protocol/typealias 同名 | 解析 receiver/self | 不建边；对应 `module_conflict`/`unsupported_type_syntax`；保留现有重复 concrete 阻断 |
| SW-MOD-10 | `typealias Cell = Other` 后使用 `Cell` receiver | 调用解析 | 不建边；诊断 `unsupported_type_syntax` |
| SW-MOD-11 | 现有 `extension Other.Cell` 与根类型 `Cell` 并存 | 根类型 receiver/self trace 与 qualified extension competition | qualified extension 不贡献根类型成员、不冒充根 extension；根类型可解析的边不被错误污染；若限定 extension 成为候选竞争则保守阻断并记录 `module_qualified_type_unresolved` |
| SW-MOD-12 | receiver 类型仅在快照外（同源集合无声明），本地无 import 绑定 | 调用解析 | 不建边；诊断 `unknown_receiver_type` |

### 8.2 类型证据、作用域与 receiver 形态

| ID | 输入/场景 | 操作与断言 | 期望 |
| --- | --- | --- | --- |
| SW-REC-01 | 参数 `func run(_ cell: Cell) { cell.write() }`，`Cell` 在另一文件 | outbound/inbound、分类字段 | 建边；`binding=swift_instance_receiver`；`struct Cell` 时为确定边 |
| SW-REC-02 | 局部 `let cell: Cell = ...; cell.write()` 与 `var cell: Cell` | 同上 | 建边且双向一致 |
| SW-REC-03 | 当前类型属性 `var cell: Cell`，方法内裸调用 `cell.write()` | outbound/inbound | 按 owner 属性显式类型解析并建边；属性来自简单 extension 也覆盖 |
| SW-REC-04 | `let cell = make() as! Cell; cell.write()` | 解析 forced cast 与 trace | 建边；非 optional 类型；双向一致（真实样本形态） |
| SW-REC-05 | `var cell: Cell?` + `cell?.write()`；`Cell!` 对应 `cell!.write()` | 解析可选注解和可选链 | 仅剥离一层 optional 后建边；不推断其他 optional 链 |
| SW-REC-06 | 闭包内使用未遮蔽的已标注参数/局部 `cell.write()` | 解析闭包作用域 | 建边；来源仍是外层明确类型证据 |
| SW-REC-07 | 属性/参数 `cell: Cell` 外层有类型，但内层 `let cell = make()` 未标注并遮蔽 | 调用内层 `cell.write()` | 不回退外层；不建边；诊断 `missing_type_evidence` |
| SW-REC-08 | 闭包参数 `{ cell in cell.write() }` 遮蔽外层已标注 `cell`，参数无类型标注 | 调用解析 | 不建边；诊断 `missing_type_evidence` |
| SW-REC-09 | `let cell = make() as? Cell; cell?.write()`；`if let cell = x as? Cell { cell.write() }`；`guard let` | 解析类型证据 | 不建边；诊断 `unsupported_type_evidence`（不实现流分析） |
| SW-REC-10 | `let cell = Cell(); cell.write()`（无显式 annotation/cast） | 解析 receiver | 不建边；诊断 `missing_type_evidence`（不做初始化表达式类型推断） |
| SW-REC-11 | `let box: Box<Cell>`、元组、闭包、`some`/`any`、`[Cell]`、`(Cell, Int)` | 解析类型注解 | 不建边；诊断 `unsupported_type_syntax` |
| SW-REC-12 | `let writer: Writer`，`protocol Writer` 声明在同源集合 | 调用 `writer.write()` | 不建边；诊断 `protocol_receiver_unsupported` |
| SW-REC-13 | `self.cell.write()`、`factory().write()`、`items[0].write()`、`(x as! Cell).write()` | 扫描 receiver 形态 | 不建边；诊断 `unsupported_receiver_shape`（若为可识别调用）；不新增类型声明边 |
| SW-REC-14 | `Cell.write()` 类型名静态调用 | outbound/inbound | 本节点不新增静态 receiver 边；不把类型名当实例；不产生确定/虚方法候选 |
| SW-REC-15 | 方法内局部 `class Cell`/嵌套类型遮蔽顶层 `Cell` 后 `cell: Cell` | 解析 receiver 类型 | 不建边并记录保守原因（`module_conflict` 或 `unsupported_type_syntax`，测试固定）；不得连到顶层 `Cell` |
| SW-REC-16 | receiver 标识符从未绑定：`unknown.write()` | 解析 | 不建边；诊断 `unknown_receiver`；不把它误当类型名 |
| SW-REC-17 | 外层参数 `cell: Cell`，方法内 `for cell in others { cell.write() }` | outbound `run` 与 inbound `Cell.write` 双向断言 | 两个方向均无边；诊断 `missing_type_evidence`；不推断集合元素类型、不回退外层 `cell: Cell` |
| SW-REC-18 | 外层参数 `cell: Cell`，`do { try f() } catch let cell { cell.write() }`；以及 `catch let cell as Cell { cell.write() }` | outbound/inbound 双向断言 | 两个方向均无边；裸 `catch let cell` 诊断 `missing_type_evidence`；`catch let cell as Cell` 诊断 `unsupported_type_evidence`；不回退外层 |
| SW-REC-19 | 外层参数 `cell: Cell`，`switch value { case let cell: cell.write(); default: break }`；以及 `case let cell as Cell` | outbound/inbound 双向断言 | 两个方向均无边；裸 pattern 诊断 `missing_type_evidence`；带类型模式诊断 `unsupported_type_evidence`；不回退外层 |
| SW-REC-20 | 外层参数 `cell: Cell`，闭包 `{ [cell = other] in cell.write() }`，以及 `[cell]`、`[weak cell]`、`[cell = other as! Cell]` 变体 | outbound/inbound 双向断言 | 两个方向均无边；诊断 `missing_type_evidence`；不推断捕获初始化器类型、不回退外层 `cell: Cell` |
| SW-REC-21 | 作用域结束后的合法对照：`for cell in others { ... }`/`catch`/`switch`/闭包捕获列表之后的同一方法仍使用外层已标注 `cell: Cell` 调用 `cell.write()` | outbound/inbound | 外部作用域不被过度阻断；合法调用建边且双向一致（对照 SW-REC-17..20 的块内无边） |
| SW-REC-22 | 捕获列表参数 `{ [cell] in ... }` 与外层 `cell: Cell` 同名但无类型证据；以及其他捕获形式含不同初始表达式 | outbound/inbound | 最近捕获绑定阻断，不把外层类型复制进闭包；双向均无边，原因按 `missing_type_evidence` 记录 |

### 8.3 成员、可见性、重载与派发

| ID | 输入/场景 | 操作与断言 | 期望 |
| --- | --- | --- | --- |
| SW-MEM-01 | `Cell` 未直接声明 `write`，只在 `class Base` 声明 `write`（或外部未知父类） | 实例 receiver trace | 不建边；诊断 `unknown_or_inherited_member`（不解析继承成员） |
| SW-MEM-02 | `Cell` 定义 `write()` 与 `write(_ value: Int)`，或 extension 增加重载 | 调用 `cell.write()` | 不建边；诊断 `ambiguous_member`；caller 仍可被扫描 |
| SW-MEM-03 | `Cell` 有同名 property `var write: () -> Void`（有点方法）与 method 同名；或只有 property | 调用 `cell.write()` | 不建边；诊断 `property_conflict`；不把 property 当方法 |
| SW-MEM-04 | `Cell` 有 `static func write()`，用实例 `cell.write()` 调用 | 解析成员 | 不建边；诊断 `static_instance_mismatch`；既有 self 静态上下文检查保持 |
| SW-MEM-05 | `private func write()` 在另一文件被 `cell.write()` 调用 | trace | 不建边；诊断 `inaccessible_member` |
| SW-MEM-06 | `private func write()` 同文件不同 owner 调用；同 owner/extension 内调用 | trace | 不同 owner 拒绝 `inaccessible_member`；同 owner 允许 |
| SW-MEM-07 | `fileprivate func write()` 同文件 vs 另一文件调用 | trace | 同文件允许；跨文件拒绝 `inaccessible_member` |
| SW-MEM-08 | 默认 internal/public/open 方法跨文件调用 | trace | 同源集合假设下允许，边带同源集标记 |
| SW-MEM-09 | candidate 文件含 `#if DEBUG ... #endif` | 解析及 trace | 不从该文件产生 Swift 边；诊断/阻断 `conditional_compilation_unsupported`；既有 self 条件编译测试保持 |
| SW-MEM-10 | `struct Cell`、`enum Cell`、`actor Cell` 的方法被实例 receiver 调用 | outbound/inbound | 建边；均为确定边（无 `dispatch` 字段） |
| SW-MEM-11 | `final class Cell` 或 `final func write()`；`class Cell` 的 `private func write()` | trace | 确定为确定边；无 `dispatch` |
| SW-MEM-12 | 非 final class 的普通 `func write()`、`override func write()`、class extension `func write()` | trace 双向 | 建边且 `resolution=lexical_candidate`、`dispatch=virtual_candidate`；`binding=swift_instance_receiver` |
| SW-MEM-13 | overload caller：同一 owner 有多个同名方法，其中 `tableView(_:cellForRowAt:)` 风格方法调用唯一 `setMode` | trace 双向 | 重载 caller 方法体被扫描；唯一 callee 建边并返回正确 call line；caller 不被误当成唯一 callee |
| SW-MEM-14 | 既有 `self.send()` 对 struct/actor/enum、非 final class 方法（含继承 owner 既有测试） | 现有测试 + 新分类断言 | 既有命中行为不退化；值类型/不可覆盖为确定；非 final class 为虚方法候选，双向一致 |
| SW-MEM-15 | 属性与重载方法同名（callable property） | 既有 `test_swift_callable_property_does_not_bind_overloaded_method` | 不得把 property 绑定为调用目标；新增 receiver 路径同规则 |
| SW-VIS-01 | `private struct Cell { func write() {} }` 与跨文件 `func run(cell: Cell) { cell.write() }`；同文件合法对照使用 `private func runSame(cell: Cell)` | outbound `run`/inbound `Cell.write` 双向断言 | 跨文件两个方向均无边，诊断 `inaccessible_member`；同文件对照双向均建边；合法对照的 caller 访问级别不得暴露私有参数类型 |
| SW-VIS-02 | `fileprivate class Cell { func write() {} }` 与跨文件 `func run(cell: Cell) { cell.write() }`；同文件合法对照使用 `fileprivate func runSame(cell: Cell)` | outbound/inbound 双向断言 | 跨文件双向无边，诊断 `inaccessible_member`；同文件对照建边（分类按既有规则），caller 的参数类型可见性合法 |
| SW-VIS-03 | `private extension Cell { func write() {} }` 在另一文件调用 `cell.write()`；同文件同 owner 与不同 owner 合法对照 | outbound/inbound 双向断言 | 跨文件双向无边，诊断 `inaccessible_member`；同文件两类对照均建边；默认成员按 `fileprivate` 检查，非 final class 的该成员仍为虚方法候选 |
| SW-VIS-04 | `fileprivate extension Cell { func write() {} }` 在另一文件调用；同文件不同 owner 合法对照 | outbound/inbound 双向断言 | 跨文件双向无边，诊断 `inaccessible_member`；同文件不同 owner 对照建边 |
| SW-VIS-05 | `fileprivate extension Cell { private func write() {} }`（成员私有 + extension 较宽组合）；同文件不同 owner 与同文件同 owner 对照 | outbound/inbound 双向断言 | 同文件不同 owner 仍被成员层拒绝，双方均记录 `inaccessible_member`；同文件同 owner 对照允许建边；跨文件同样拒绝 |
| SW-VIS-06 | `private`/`fileprivate extension Cell` 的默认成员在同文件非 owner 调用；另测 `private extension Cell { internal func write() {} }` 的跨文件调用 | outbound/inbound 双向断言 | 默认成员的两种同文件调用均允许建边；显式 `internal` 成员在目标类型可见时允许跨文件建边，编译器警告不作为解析失败；按成员实际访问级别和 owner 分类，双向一致 |

### 8.4 共享图、解析失败、预算与诊断

| ID | 输入/场景 | 操作与断言 | 期望 |
| --- | --- | --- | --- |
| SW-GR-01 | 跨文件三方法链：`A.run -> B.submit`（实例 receiver）-> `B.send`（self），`B`/`A` 不同文件 | outbound/inbound depth=1/2，比较边与调用行/分类 | 两个方向共享同一 AST 边集合；`hop` 与 `call_line` 正确；分类在双向一致 |
| SW-GR-02 | `direction=both` 与分别 inbound/outbound 对同一直接边 | 断言边集合来源一致 | 直接边和分类一致，不因方向使用不同解析规则 |
| SW-GR-03 | 屏障调用存在（未绑定 receiver、模块限定类型、重载目标） | trace 返回结构 | 不出现于 `callees`/`locations`；仅出现在 `unresolved`；字段、reason 稳定且去重排序 |
| SW-GR-04 | 构造超过 20 个未解析候选 | 检查列表长度和标志 | 最多 20 条；`unresolved_limited=true`；排序确定；不影响已返回的合法边 |
| SW-GR-05 | caller 或 callee 候选文件语法损坏 | trace/outline | `scan.parse_errors > 0`；该文件不产生 Swift 边；不得把解析失败当成无竞争；既有 `test_swift_incomplete_parse_has_no_navigation_symbols` 保持 |
| SW-GR-06 | 精确设置 parse 文件/字节预算，使候选类型声明或重载竞争文件无法解析 | 重新创建 backend 后 trace | 不建边；`scan.limited=true`；不得只解析首个候选后返回错误确定边 |
| SW-GR-07 | 90 个无关 Swift 文件与一个相关 `Screen`/`Cell` 文件共存 | trace self/receiver | 无关文件不被 AST 解析；`parsed_files` 只计相关文件（扩展现有无关文件预算测试） |
| SW-GR-08 | 所有现有 Swift 测试、Java/Kotlin/Objective-C/native 回归 | 全套测试 | 原有行为不回滚；新增字段只影响预期断言；完整测试通过 |

### 8.5 固定真实回归与配对协议

| ID | 输入/场景 | 操作与断言 | 期望 |
| --- | --- | --- | --- |
| SW-REAL-01 | 固定 11 Swift 文件、完整 commit、manifest | 校验路径/SHA-256/版本/使用历史 | 11 文件哈希与 manifest 一致；`used_in_development` 和 2026-12-16/17 历史记录存在；报告明确非 holdout |
| SW-REAL-02 | `swift-cell-setmode-in`（setMode inbound） | 内置 trace depth=1 与文本配对 | 12 处 `cell.setMode` 全部命中为 `virtual_candidate`；确定目标 0；调用行与 533..589 一致；全部有回读 |
| SW-REAL-03 | `swift-networkrequest-out` | 内置 outbound depth=1 与文本配对 | 仅 2 处 self.prepareData 确定目标（120、124）；无虚方法命中；额外返回计入未标注候选并报告 |
| SW-REAL-04 | `swift-preparedata-in` | 内置 inbound depth=1 | 2 处 self.prepareData 确定命中；行 74 裸调用不进边，诊断 `unsupported_bare_call` |
| SW-REAL-05 | `swift-updateswitch-in` | 内置 inbound depth=1 | 行 104 self.updateSwitchState 1 处确定命中 |
| SW-REAL-06 | `swift-push-unknown-out` / `swift-setupsubviews-out` | 内置 outbound depth=1 | 无已解析边；分别记录 `self.push` 的 `unknown_or_inherited_member`、`view.addSubview` 的 `unknown_receiver`、`tableView.snp.makeConstraints` 的 `unsupported_receiver_shape`，不误连本地同名成员 |
| SW-REAL-07 | 文本 vs 内置同范围同预算 | 运行后比较 `run-config` | 同一 11 文件临时副本、同一问题/方向/深度/预算/tokenizer；均 `complete=true`、`source_unchanged=true`；原始 raw 保留 |
| SW-REAL-08 | 评分单测：金标确定/虚方法/屏障；内置正确分类、错误分类、文本词法候选 | 调用 scorer | 虚方法不进入确定分母；`false_deterministic`/`classification_mismatch` 不计命中；屏障误连单列；文本列不冒充派发分类 |
| SW-REAL-09 | 读取原始数据重算评分 | 重新运行 scorer 对比 `scores.json` | 逐方法、逐题结果一致；改动标签/问题/来源哈希必须使校验失败 |

## 9. 交付物与完成检查（待审核后执行）

本设计批准后，实施阶段交付：

1. 上述设计与测试矩阵对应的自动化测试，先观察 RED 再实现；
2. `swift_index.py` 与 `builtin_index.py` 适配实现，保留既有 Swift API/符号/qn；
3. 固定 Swift 回归集 manifest/labels/questions 与冻结源码；旧 Swift 审计 JSON 不覆盖；
4. 文本/内置索引配对 runner/scorer、原始 raw、评分和报告；报告写明 11 文件回归集与使用历史、非独立 holdout、真实样本覆盖与限制；
5. 配对报告特别记录：真实 12 处 `cell.setMode` 属于虚方法候选；固定快照未提供模块限定类型/模块冲突真实样本，仅由合成测试覆盖；文本检索的类别命中不代表派发判定；
6. 验证命令：Java/Swift/其他后端 focused、完整测试、Ruff、`git diff --check`，以及 Kotlin/既有历史交付保护指纹复核（如有相关文件变动）；
7. 本节点不提交 Git commit，最终一次性交回用户审核。

## 10. 审核状态与修订记录

已确认：

1. 方案 1（同源集合内保守模块模型）保持不变。
2. 固定 11 个 Swift 文件哈希已核对匹配；`cell.setMode(...)` 固定源码中 **12 处**全部纳入标签，无需排除。
3. 范围、派发评分口径和回归集口径已获认可。

2026-12-18 审核修订（已写入本设计第 4.3 节、第 4.4 节、第 5.3 节和第 8 节测试矩阵）：

1. **词法遮蔽补齐**：`for-in` 绑定、`catch`/`switch` 模式绑定、闭包捕获列表均作为最近遮蔽绑定；不支持类型推断时直接阻断，禁止回退外层带类型绑定。补充 SW-REC-17..22 双向反例及作用域结束后的合法对照。
2. **类型和 extension 有效可见性**。根据成员显式修饰符或 extension 默认级别确定成员访问范围，再检查目标类型可见性。顶层 `private extension` 默认成员允许同文件不同 owner 访问，显式成员修饰符可覆盖 extension 默认级别。所有实际可见性拒绝统一记录 `inaccessible_member`。SW-VIS-01..06 已同步修正，合法对照的 caller 访问级别同时满足 Swift 要求。
3. 实施计划位于 `docs/superpowers/plans/2026-12-18-swift-module-receiver.md`。主审核已通过修订设计和计划，产品实现前先冻结源码、问题和标签，Task 3 复核冻结产物后执行配对。

本轮主审核使用 Apple Swift 6.3.3 的 `swiftc -typecheck` 检查访问规则。顶层 `private extension` 默认成员的同文件非 owner 调用通过，跨文件调用失败并报告 `fileprivate` 限制。extension 内显式 `internal` 成员的跨文件调用通过并有警告。显式 `private` 成员的同文件非 owner 调用被拒绝。私有类型的同文件合法参数对照需要给 caller 标注 `private` 或 `fileprivate`。本轮仅修订设计和计划，产品测试与配对尚未执行。

（本文件仅设计与测试矩阵，尚未编写产品代码。）
