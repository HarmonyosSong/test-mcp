"""In-memory, snapshot-scoped callable index for TypeScript, ArkTS and Kotlin."""

from __future__ import annotations

import hashlib
import json
import re
from collections import Counter
from dataclasses import dataclass
from fnmatch import fnmatchcase

import anyio
from tree_sitter import Node

from . import import_callers as grammar
from .code_index_stdio import CodeIndexUnavailable
from .import_callers import (
    EXTENSIONS,
    IDENTIFIER,
    _bindings,
    _caller,
    _default_details,
    _derived_classes,
    _exported_function,
    _exported_member,
    _function_references,
    _inherited_member,
    _initializer_call,
    _instance_callable,
    _local_inheritance,
    _method_sites,
    _namespace_functions,
    _namespace_target,
    _nodes,
    _static_method,
    _static_references,
    import_callers,
    snapshot_parser,
    static_method_callers,
)
from .java_index import java_definitions, java_project_calls
from .package_routes import PackageRoutes
from .receiver_callers import receiver_callers, receiver_edges
from .swift_index import swift_members, swift_project_calls

COLS = ["name", "label", "lines", "qn"]
BUILTIN_EXTENSIONS = EXTENSIONS + (".kt", ".kts", ".swift", ".java", ".m", ".mm")


@dataclass(frozen=True)
class Symbol:
    path: str
    name: str
    owner: str
    start: int
    end: int
    qn: str
    component: bool
    static: bool
    namespace: bool = False
    initializer: bool = False

    def row(self):
        return [
            self.name,
            "FieldInitializer"
            if self.initializer
            else ("Method" if self.owner and not self.namespace else "Function"),
            f"{self.start}-{self.end}",
            self.qn,
        ]


def _identifier(node: Node) -> str:
    name = node.child_by_field_name("name")
    return name.text.decode() if name and IDENTIFIER.fullmatch(name.text) else ""


def _definitions(root: Node, path: str, project: str, *, include_local=False):
    if path.endswith((".kt", ".kts")):
        return _kotlin_definitions(root, path, project)
    if path.endswith(".swift"):
        return _swift_definitions(root, path, project)
    if path.endswith(".java"):
        return _java_definitions(root, path, project)
    if path.endswith((".m", ".mm")):
        return _objc_definitions(root, path, project)
    # Include extension and complete relative path in the module identity.
    module = hashlib.sha256(path.encode()).hexdigest()[:32]
    found = []
    owners = Counter(
        _identifier(decl)
        for stmt in root.named_children
        if (decl := stmt.child_by_field_name("declaration") or stmt).type
        in {"class_declaration", "struct_declaration"}
    )
    for statement in root.named_children:
        decl = statement.child_by_field_name("declaration") or statement
        owner = ""
        if decl.type == "function_declaration":
            nodes = [decl]
        elif decl.type in {"struct_declaration", "class_declaration"}:
            owner = _identifier(decl)
            body = decl.child_by_field_name("body")
            if not owner or not body or owners[owner] != 1:
                continue
            counts = Counter(_identifier(m) for m in body.named_children)
            nodes = [
                m
                for m in body.named_children
                if counts[_identifier(m)] == 1
                and (
                    _instance_callable(m)
                    or (decl.type == "class_declaration" and _static_method(m))
                    or _initializer_call(m)
                )
            ]
        else:
            continue
        for node in nodes:
            name = _identifier(node)
            if not name:
                continue
            qn = ".".join(filter(None, [project, module, owner, name]))
            found.append(
                (
                    Symbol(
                        path,
                        name,
                        owner,
                        node.start_point.row + 1,
                        node.end_point.row + 1,
                        qn,
                        decl.type == "struct_declaration",
                        _static_method(node),
                        initializer=bool(_initializer_call(node)),
                    ),
                    node,
                )
            )
    for (space, function), node in _namespace_functions(root, include_local=include_local).items():
        owner, name = space.decode(), function.decode()
        qn = ".".join([project, module, owner, name])
        found.append(
            (
                Symbol(
                    path,
                    name,
                    owner,
                    node.start_point.row + 1,
                    node.end_point.row + 1,
                    qn,
                    component=False,
                    static=False,
                    namespace=True,
                ),
                node,
            )
        )
    counts = Counter(s.qn for s, _ in found)
    return [(s, n) for s, n in found if counts[s.qn] == 1]


_SWIFT_TYPES = {"class_declaration", "struct_declaration", "enum_declaration", "actor_declaration"}


def _swift_owner(statement: Node) -> str:
    """Swift extensions have a user_type name. Keep only simple nominal targets."""
    if statement.type not in _SWIFT_TYPES:
        return ""
    name = statement.child_by_field_name("name")
    if not name:
        return ""
    if name.type == "type_identifier":
        return name.text.decode()
    if (
        name.type == "user_type"
        and len(name.named_children) == 1
        and name.named_children[0].type == "type_identifier"
        and not any(n.type == "type_constraints" for n in statement.named_children)
    ):
        return name.text.decode()
    return ""


def _swift_symbol(symbol: dict) -> Symbol:
    return Symbol(
        symbol["path"],
        symbol["name"],
        symbol["owner"],
        symbol["start"],
        symbol["end"],
        symbol["qn"],
        False,
        symbol["static"],
    )


def _swift_members(root: Node, path: str, project: str):
    """适配 swift_index 的定义字典，保持既有 Symbol/outline 约定。"""
    for symbol, node in swift_members(root, path, project):
        yield _swift_symbol(symbol), node


def _swift_definitions(root: Node, path: str, project: str):
    found = list(_swift_members(root, path, project))
    counts = Counter(symbol.qn for symbol, _ in found)
    return [(symbol, node) for symbol, node in found if counts[symbol.qn] == 1]


def _swift_file_private(node: Node) -> bool:
    return any(
        n.type == "modifiers" and re.search(rb"\b(?:fileprivate|private)\b", n.text)
        for n in node.named_children
    )


def _swift_local_nested_target(name: Node, root: Node) -> bool:
    """Recognize qualified targets declared as nested types in this file."""
    parts = name.named_children
    if len(parts) < 2 or any(part.type != "type_identifier" for part in parts):
        return False
    declarations = root.named_children
    for part in parts:
        matches = [
            node
            for node in declarations
            if node.type in _SWIFT_TYPES
            and (identifier := node.child_by_field_name("name")) is not None
            and identifier.type == "type_identifier"
            and identifier.text == part.text
        ]
        if len(matches) != 1:
            return False
        body = matches[0].child_by_field_name("body")
        declarations = body.named_children if body else []
    return True


def _swift_calls(contents, parse, project, target: Symbol, direction: str, depth: int):
    """适配项目级 Swift 边与未解析诊断，复用现有图遍历。"""
    raw_edges, _definitions, unresolved = swift_project_calls(
        contents, parse, project, target, direction, depth
    )
    edges = [
        (
            _swift_symbol(caller),
            _swift_symbol(callee),
            line,
            details,
        )
        for caller, callee, line, details in raw_edges
    ]
    return edges, unresolved


def _objc_definitions(root: Node, path: str, project: str):
    """Index implemented Objective-C methods from class implementations."""
    if root.has_error and not path.endswith(".mm"):
        return []
    module = hashlib.sha256(path.encode()).hexdigest()[:32]
    found = []
    for implementation in root.named_children:
        if implementation.type != "class_implementation" or implementation.has_error:
            continue
        owner_node = next(
            (child for child in implementation.named_children if child.type == "identifier"), None
        )
        if not owner_node:
            continue
        owner = owner_node.text.decode()
        methods = [
            node
            for wrapper in implementation.named_children
            if wrapper.type == "implementation_definition"
            for node in wrapper.named_children
            if node.type == "method_definition"
        ]
        selectors = [
            ("+" if node.children[0].text == b"+" else "-") + _objc_selector(node)
            for node in methods
        ]
        counts = Counter(selector for selector in selectors if selector)
        for node, selector in zip(methods, selectors, strict=True):
            if not selector or counts[selector] != 1:
                continue
            name = selector
            qn = ".".join(filter(None, [project, module, owner, name]))
            found.append(
                (
                    Symbol(
                        path,
                        name,
                        owner,
                        node.start_point.row + 1,
                        node.end_point.row + 1,
                        qn,
                        False,
                        False,
                    ),
                    node,
                )
            )
    counts = Counter(symbol.qn for symbol, _ in found)
    return [(symbol, node) for symbol, node in found if counts[symbol.qn] == 1]


def _java_symbol(symbol, node):
    return Symbol(
        **symbol,
        component=False,
        static=bool(
            next(
                (
                    child
                    for child in node.named_children
                    if child.type == "modifiers" and b"static" in child.text.split()
                ),
                None,
            )
        ),
    )


def _java_definitions(root: Node, path: str, project: str):
    return [
        (_java_symbol(symbol, node), node)
        for symbol, node in java_definitions(root, path, project)
    ]


def _java_calls(contents, parse, project, target, direction, depth):
    target_data = {
        "path": target.path,
        "name": target.name,
        "owner": target.owner,
        "qn": target.qn,
    }
    edges, definitions = java_project_calls(
        contents, parse, project, target_data, direction, depth
    )
    by_qn = {symbol["qn"]: _java_symbol(symbol, node) for symbol, node in definitions}
    return [
        (by_qn[caller["qn"]], by_qn[callee["qn"]], line, details)
        for caller, callee, line, details in edges
        if caller["qn"] in by_qn and callee["qn"] in by_qn
    ]


def _objc_calls(contents, parse, project, only_path):
    """Resolve Objective-C self messages and uniquely implemented class messages."""
    root = parse(only_path)
    # Preprocessor nodes such as #import and #define are expected in real .m
    # files. They do not make otherwise complete method/message nodes unsafe
    # for same-file lexical matching. Parse errors remain a hard stop because
    # they can change the surrounding method scope.
    if not root or root.has_error:
        return []
    definitions = {
        node.id: (symbol, node) for symbol, node in _objc_definitions(root, only_path, project)
    }
    classes = {}
    for implementation in root.named_children:
        if implementation.type != "class_implementation":
            continue
        name = next(
            (
                child.text.decode()
                for child in implementation.named_children
                if child.type == "identifier"
            ),
            None,
        )
        if name:
            classes.setdefault(name, []).append(implementation)
    by_owner_name = {}
    for symbol, node in definitions.values():
        by_owner_name.setdefault((symbol.owner, symbol.name), []).append((symbol, node))
    blocked = set()
    for owner in classes:
        pattern = rb"@(?:implementation|interface)\s+" + re.escape(owner.encode()) + rb"\b"
        for path, data in contents.items():
            if path == only_path or not path.endswith((".m", ".mm")):
                continue
            if re.search(pattern, data):
                # A category or a competing implementation may alter lookup.
                blocked.add(owner)
                break
    edges = []
    for call in _nodes(root):
        if call.type != "message_expression":
            continue
        receiver = call.child_by_field_name("receiver")
        if not receiver or receiver.text != b"self":
            continue
        selector = _objc_message_selector(call)
        if not selector:
            continue
        scope = call.parent
        while scope and scope.type != "method_definition":
            if scope.type in {"block", "block_literal", "lambda_expression"}:
                scope = None
                break
            scope = scope.parent
        caller = definitions.get(scope.id, (None,))[0] if scope else None
        if not caller or caller.owner in blocked or len(classes.get(caller.owner, ())) != 1:
            continue
        caller_node = next(
            (node for symbol, node in definitions.values() if symbol == caller), None
        )
        is_class = bool(caller_node and caller_node.children[0].text == b"+")
        if caller_node and any(
            node.type == "assignment_expression"
            and (left := node.child_by_field_name("left")) is not None
            and left.text == b"self"
            for node in _nodes(caller_node)
        ):
            continue
        candidates = by_owner_name.get((caller.owner, ("+" if is_class else "-") + selector), [])
        if len(candidates) == 1 and candidates[0][0] != caller:
            edges.append(
                (
                    caller,
                    candidates[0][0],
                    call.start_point.row + 1,
                    {"binding": "objc_self", "call_byte_column": call.start_point.column + 1},
                )
            )

    implementation_cache = {}

    def unique_implementation(owner):
        """用 AST 证明 owner 只有一个实现；候选无法解析时视为不唯一。"""
        if owner not in implementation_cache:
            found = []
            blocked = False
            owner_pattern = rb"\b" + re.escape(owner.encode()) + rb"\b"
            for path, data in contents.items():
                if not path.endswith((".m", ".mm")):
                    continue
                # 词法条件只排除不可能包含该 owner 的文件，不用它计算实现数。
                if not re.search(rb"@implementation\b", data) or not re.search(
                    owner_pattern, data
                ):
                    continue
                candidate_root = parse(path)
                if not candidate_root or candidate_root.has_error:
                    blocked = True
                    break
                for implementation in _nodes(candidate_root):
                    if implementation.type != "class_implementation":
                        continue
                    name = next(
                        (
                            child.text.decode()
                            for child in implementation.named_children
                            if child.type == "identifier"
                        ),
                        None,
                    )
                    if name == owner:
                        found.append((path, implementation))
            implementation_cache[owner] = (
                found[0] if not blocked and len(found) == 1 else None
            )
        return implementation_cache[owner]

    def has_file_scope_declaration(root, receiver):
        """递归检查文件作用域变量，排除方法、类及闭包内的局部声明。"""
        for node in _nodes(root):
            if node.type != "declaration":
                continue
            parent = node.parent
            is_file_scope = False
            while parent:
                if parent.type == "translation_unit":
                    is_file_scope = True
                    break
                if parent.type in {
                    "method_definition",
                    "function_definition",
                    "class_interface",
                    "class_implementation",
                    "class_extension",
                    "block",
                    "block_literal",
                }:
                    break
                parent = parent.parent
            if is_file_scope and any(
                child.type == "identifier" and child.text == receiver
                for child in _nodes(node)
            ):
                return True
        return False

    header_global_cache = {}

    def header_global_shadow(receiver_name):
        """头文件可能经 import 可见；候选无法解析时按存在遮蔽处理。"""
        if receiver_name not in header_global_cache:
            receiver = receiver_name.encode()
            owner_pattern = rb"\b" + re.escape(receiver) + rb"\b"
            shadowed = False
            # 不实现完整 import 图：任何含 receiver 的头文件都是保守候选。
            for path, data in contents.items():
                if not path.endswith(".h") or not re.search(owner_pattern, data):
                    continue
                header_root = parse(path)
                if not header_root or header_root.has_error:
                    shadowed = True
                    break
                if has_file_scope_declaration(header_root, receiver):
                    shadowed = True
                    break
            header_global_cache[receiver_name] = shadowed
        return header_global_cache[receiver_name]

    instance_variable_cache = {}

    def visible_instance_variables(owner):
        """收集 owner 及已知父类声明的实例变量；无法解析时返回 None。"""
        if owner not in instance_variable_cache:
            variables = set()
            pending = [owner]
            seen = set()
            blocked = False
            while pending and not blocked:
                current = pending.pop()
                if current in seen:
                    continue
                seen.add(current)
                declaration_pattern = rb"@(?:interface|implementation)\b"
                owner_pattern = rb"\b" + re.escape(current.encode()) + rb"\b"
                declaration_found = current in {"NSObject", "NSProxy"}
                # 类名在 Objective-C 中全局可见；不猜测 import 是否命中，
                # 同 owner 的头文件声明都作为可能可见的保守候选。
                for path, data in contents.items():
                    if not path.endswith((".h", ".m", ".mm")):
                        continue
                    # 分别匹配声明关键字和 owner，容纳二者之间的合法注释；
                    # 词法命中只调度 AST parse，不能证明声明存在或不存在。
                    if not re.search(declaration_pattern, data) or not re.search(
                        owner_pattern, data
                    ):
                        continue
                    candidate_root = parse(path)
                    if not candidate_root or candidate_root.has_error:
                        blocked = True
                        break
                    # include guard 和条件编译会把声明包在 preproc 节点内。
                    for scope in _nodes(candidate_root):
                        if scope.type not in {
                            "class_interface",
                            "class_implementation",
                            "class_extension",
                        }:
                            continue
                        identifiers = [
                            child.text.decode()
                            for child in scope.named_children
                            if child.type == "identifier"
                        ]
                        if not identifiers or identifiers[0] != current:
                            continue
                        declaration_found = True
                        for node in _nodes(scope):
                            if node.type == "instance_variable":
                                variables.update(
                                    child.text.decode()
                                    for child in _nodes(node)
                                    if child.type == "identifier"
                                )
                        if (
                            scope.type == "class_interface"
                            and len(identifiers) > 1
                            and any(child.type == ":" for child in scope.children)
                        ):
                            pending.append(identifiers[1])
                if not declaration_found:
                    # 未命中不能证明声明不存在；继承作用域未知时放弃连边。
                    blocked = True
            instance_variable_cache[owner] = None if blocked else frozenset(variables)
        return instance_variable_cache[owner]

    # Inbound class messages can originate in another implementation. Lexical
    # matching only schedules bounded parses; it never establishes an edge.
    class_roots = {only_path: root}
    for owner in classes:
        message_pattern = rb"\[\s*" + re.escape(owner.encode()) + rb"\s+"
        for path, data in contents.items():
            if path == only_path or not path.endswith((".m", ".mm")):
                continue
            if re.search(message_pattern, data):
                candidate_root = parse(path)
                if candidate_root and not candidate_root.has_error:
                    class_roots[path] = candidate_root

    resolved_receivers = {}
    for caller_path, caller_root in class_roots.items():
        caller_definitions = {
            node.id: (symbol, node)
            for symbol, node in _objc_definitions(caller_root, caller_path, project)
        }
        for call in _nodes(caller_root):
            if call.type != "message_expression":
                continue
            receiver = call.child_by_field_name("receiver")
            if not receiver or receiver.type != "identifier" or receiver.text == b"self":
                continue
            receiver_name = receiver.text.decode()
            selector = _objc_message_selector(call)
            if not selector:
                continue
            scope = call.parent
            while scope and scope.type != "method_definition":
                if scope.type in {"block", "block_literal", "lambda_expression"}:
                    scope = None
                    break
                scope = scope.parent
            caller_pair = caller_definitions.get(scope.id) if scope else None
            if not caller_pair:
                continue
            caller, caller_node = caller_pair
            caller_implementation = unique_implementation(caller.owner)
            owner_node = caller_node
            while owner_node and owner_node.type != "class_implementation":
                owner_node = owner_node.parent
            if (
                not caller_implementation
                or not owner_node
                or caller_implementation != (caller_path, owner_node)
            ):
                continue
            shadowed = any(
                node.type in {"declaration", "parameter_declaration", "method_parameter"}
                and any(
                    child.type == "identifier" and child.text == receiver.text
                    for child in _nodes(node)
                )
                for node in _nodes(caller_node)
            ) or has_file_scope_declaration(caller_root, receiver.text)
            if not shadowed:
                shadowed = header_global_shadow(receiver_name)
            if not shadowed:
                instance_variables = visible_instance_variables(caller.owner)
                shadowed = (
                    instance_variables is None or receiver_name in instance_variables
                )
            if shadowed:
                continue
            if receiver_name not in resolved_receivers:
                implementation = unique_implementation(receiver_name)
                target_definitions = []
                if implementation:
                    target_path, _owner_node = implementation
                    target_root = parse(target_path)
                    if target_root and not target_root.has_error:
                        target_definitions = [
                            (symbol, node)
                            for symbol, node in _objc_definitions(
                                target_root, target_path, project
                            )
                            if symbol.owner == receiver_name
                        ]
                resolved_receivers[receiver_name] = target_definitions
            candidates = [
                (symbol, node)
                for symbol, node in resolved_receivers[receiver_name]
                if symbol.name == "+" + selector
            ]
            if len(candidates) == 1 and candidates[0][0] != caller:
                edges.append(
                    (
                        caller,
                        candidates[0][0],
                        call.start_point.row + 1,
                        {
                            "binding": "objc_class",
                            "call_byte_column": call.start_point.column + 1,
                        },
                    )
                )
    return edges


def _objc_selector(method: Node) -> str:
    """Build a full Objective-C selector while retaining argument labels."""
    children = method.named_children
    try:
        index = next(i for i, node in enumerate(children) if node.type == "identifier")
    except StopIteration:
        return ""
    parts = [children[index].text.decode()]
    for child in children[index + 1 :]:
        if child.type == "method_parameter":
            parts[-1] += ":"
        elif child.type == "identifier":
            parts.append(child.text.decode())
    return "".join(parts)


def _objc_message_selector(message: Node) -> str:
    """Build a message selector from the alternating label/argument nodes."""
    method = message.child_by_field_name("method")
    if method is None:
        return ""
    children = message.children
    parts = [method.text.decode()]
    start = children.index(method) + 1
    for index, child in enumerate(children[start:], start):
        if child.type == ":":
            parts[-1] += ":"
        elif message.field_name_for_child(index) == "method":
            parts.append(child.text.decode())
    return "".join(parts)


def _kotlin_class_members(body: Node | None):
    """展开类体直接成员及其 companion object 成员，保持外层类作为 owner。"""
    if body is None:
        return []
    members = []
    for child in body.named_children:
        if child.type == "companion_object":
            companion_body = next(
                (n for n in child.named_children if n.type == "class_body"), None
            )
            if companion_body:
                members.extend(companion_body.named_children)
        else:
            members.append(child)
    return members


def _kotlin_definitions(root: Node, path: str, project: str):
    module = hashlib.sha256(path.encode()).hexdigest()[:32]
    package = next(
        (
            next(
                (c.text.decode() for c in n.named_children if c.type == "qualified_identifier"), ""
            )
            for n in root.named_children
            if n.type == "package_header"
        ),
        "",
    )
    found = []
    for statement in root.named_children:
        if statement.type == "function_declaration":
            owner, nodes = "", [statement]
        elif statement.type in {"class_declaration", "object_declaration", "interface_declaration"}:
            name_node = statement.child_by_field_name("name")
            body = next(
                (
                    n
                    for n in statement.named_children
                    if n.type in {"class_body", "enum_class_body"}
                ),
                None,
            )
            if not name_node or not body:
                continue
            owner = name_node.text.decode()
            nodes = [
                n
                for n in _kotlin_class_members(body)
                if n.type == "function_declaration"
            ]
        else:
            continue
        counts = Counter(_identifier(n) for n in nodes)
        for node in nodes:
            name_node = node.child_by_field_name("name")
            name = name_node.text.decode() if name_node else ""
            if not name or any(c.type == "." for c in node.children):
                continue
            # Overloads still need callable identities so calls inside each body
            # can be indexed. Their arity and types are not enough to resolve
            # Kotlin overload selection, so retain the source line in the qn and
            # leave ambiguous callee binding blocked by the declaration count.
            overload = f"@line{node.start_point.row + 1}" if counts[name] > 1 else ""
            qn = ".".join(filter(None, [project, module, package, owner, name + overload]))
            found.append(
                (
                    Symbol(
                        path,
                        name,
                        owner,
                        node.start_point.row + 1,
                        node.end_point.row + 1,
                        qn,
                        False,
                        False,
                    ),
                    node,
                )
            )
    counts = Counter(s.qn for s, _ in found)
    return [(s, n) for s, n in found if counts[s.qn] == 1]


def _kotlin_candidates(contents, target, root, direction, preferred, project, depth=2):
    """Use lexical relevance only to schedule bounded AST parses."""
    priorities = {target.path: 0}
    if preferred in contents and preferred.endswith((".kt", ".kts")):
        priorities.setdefault(preferred, 1)
    kotlin_files = [
        (path, data) for path, data in contents.items() if path.endswith((".kt", ".kts"))
    ]
    related = {}
    if direction != "inbound":
        # Fixed lexical patterns avoid a growing alternation of reference names.
        declaration_pattern = re.compile(
            rb"\b(?:fun\s+(?:<[^>]*>\s*)?(?:[\w?.<>]+\s*\.\s*)?|(?:val|var)\s+)"
            rb"([A-Za-z_][A-Za-z_0-9]*)"
        )
        call_pattern = re.compile(rb"\b([A-Za-z_][A-Za-z_0-9]*)\s*(?:\(|\{)")
        import_pattern = re.compile(rb"(?m)^\s*import\s+([\w.]+)(?:[ \t]+as[ \t]+(\w+))?")
        declarations = {}
        aliases = {}
        for path, data in kotlin_files:
            aliases[path] = {}
            for imported in import_pattern.finditer(data):
                name = imported[1].rsplit(b".", 1)[-1]
                aliases[path].setdefault(imported[2] or name, set()).add(name)
            matches = list(declaration_pattern.finditer(data))
            for index, match in enumerate(matches):
                end = matches[index + 1].start() if index + 1 < len(matches) else len(data)
                declarations.setdefault(match[1], []).append((path, data[match.end() : end]))

        def references(path, data):
            names = set(call_pattern.findall(data))
            return names | {original for name in names for original in aliases[path].get(name, ())}

        declaration = next(
            (
                node
                for symbol, node in _kotlin_definitions(root, target.path, project)
                if symbol == target
            ),
            None,
        )
        frontier = references(target.path, declaration.text) if declaration else set()
        frontier.discard(target.name.encode())
        # A name's declaration bodies only need expansion once, including local callees.
        visited = set()
        for hop in range(1, min(depth, 2) + 1):
            next_frontier = set()
            for name in frontier - visited:
                for path, body in declarations.get(name, ()):
                    related.setdefault(path, hop)
                    if hop < depth:
                        next_frontier.update(references(path, body))
            visited.update(frontier)
            frontier = next_frontier
    token = rb"\b" + re.escape(target.name.encode()) + rb"\b"
    call = re.compile(token + rb"\s*(?:\(|\{)")
    imported = re.compile(rb"(?m)^\s*import[^\n]*\." + token)
    star_import_pattern = re.compile(rb"(?m)^\s*import\s+([\w.]+)\.\*")
    package_pattern = re.compile(rb"(?m)^\s*package\s+([\w.]+)")
    outbound_star_packages = set()
    outbound_star_names = set()
    if direction == "outbound":
        outbound_star_packages = {
            match[1] for match in star_import_pattern.finditer(contents[target.path])
        }
        declaration = next(
            (
                node
                for symbol, node in _kotlin_definitions(root, target.path, project)
                if symbol == target
            ),
            None,
        )
        if declaration:
            outbound_star_names = {
                callee.text
                for node in _nodes(declaration)
                if node.type == "call_expression"
                and node.named_children
                and (callee := node.named_children[0]).type == "identifier"
            }
    target_package = package_pattern.search(contents[target.path])
    target_package = target_package[1] if target_package else b""

    def rank(item):
        path, data = item
        if path in priorities:
            return priorities[path]
        if outbound_star_packages and outbound_star_names:
            package = package_pattern.search(data)
            if (
                package
                and package[1] in outbound_star_packages
                and any(
                    re.search(
                        rb"\bfun\s+(?:<[^>]*>\s*)?" + re.escape(name) + rb"\b",
                        data,
                    )
                    for name in outbound_star_names
                )
            ):
                return 2
        if direction != "outbound" and imported.search(data):
            return 2
        if direction != "outbound" and call.search(data):
            package = package_pattern.search(contents[target.path])
            package_name = package[1] if package else b""
            if any(match[1] == package_name for match in star_import_pattern.finditer(data)):
                return 2
        if path in related:
            return 2 + related[path]
        if direction != "outbound" and call.search(data):
            package = package_pattern.search(data)
            if (package[1] if package else b"") == target_package:
                return 4
            return 5
        return 6

    return dict(sorted(kotlin_files, key=rank))


def _kotlin_calls(contents, parse, project):
    """Resolve unique top-level bindings, singleton objects and same-class calls."""
    definitions = {}
    packages = {}
    roots = {}
    imports = {}
    star_imports = {}
    declared = {}
    private = set()
    inherited_owners = set()
    supertypes = {}
    classifiers = {}
    for path in contents:
        if not path.endswith((".kt", ".kts")):
            continue
        root = parse(path)
        if not root:
            continue
        roots[path] = root
        package = next(
            (
                next(
                    (c.text.decode() for c in n.named_children if c.type == "qualified_identifier"),
                    "",
                )
                for n in root.named_children
                if n.type == "package_header"
            ),
            "",
        )
        packages[path] = package
        for symbol, node in _kotlin_definitions(root, path, project):
            definitions[path, node.id] = (symbol, node)
        declared[path] = {}
        for node in root.named_children:
            owner = ""
            nodes = [node]
            if node.type == "type_alias":
                alias = next(
                    (child for child in node.named_children if child.type == "identifier"), None
                )
                if alias:
                    classifiers.setdefault((package, alias.text.decode()), []).append((path, node))
            if node.type in {"class_declaration", "object_declaration", "interface_declaration"}:
                owner = _identifier(node)
                classifiers.setdefault((package, owner), []).append((path, node))
                delegation = next(
                    (n for n in node.named_children if n.type == "delegation_specifiers"),
                    None,
                )
                if delegation:
                    inherited_owners.add((path, owner))
                    names = []
                    for specifier in delegation.named_children:
                        user_type = next(
                            (n for n in _nodes(specifier) if n.type == "user_type"), None
                        )
                        if user_type:
                            parts = [
                                child.text.decode()
                                for child in user_type.named_children
                                if child.type == "identifier"
                            ]
                            if parts:
                                names.append(".".join(parts))
                    supertypes[path, owner] = names
                body = next(
                    (n for n in node.named_children if n.type in {"class_body", "enum_class_body"}),
                    None,
                )
                nodes = _kotlin_class_members(body)
                for child in _nodes(node):
                    if child.type == "class_parameter" and child.named_children:
                        key = (
                            owner,
                            next(
                                (
                                    n.text.decode()
                                    for n in child.named_children
                                    if n.type == "identifier"
                                ),
                                "",
                            ),
                        )
                        declared[path].setdefault(key, []).append(child)
            for child in nodes:
                if child.type == "function_declaration":
                    declared[path].setdefault((owner, _identifier(child)), []).append(child)
                    modifiers = next(
                        (n for n in child.named_children if n.type == "modifiers"), None
                    )
                    if modifiers and any(n.text == b"private" for n in _nodes(modifiers)):
                        private.add((path, child.id))
                elif child.type == "property_declaration":
                    for variable in _nodes(child):
                        if variable.type == "variable_declaration" and variable.named_children:
                            key = (owner, variable.named_children[0].text.decode())
                            declared[path].setdefault(key, []).append(variable)
                elif owner and child.type in {
                    "class_declaration",
                    "object_declaration",
                    "interface_declaration",
                }:
                    declared[path].setdefault((owner, _identifier(child)), []).append(child)
        aliases = {}
        stars = []
        for node in root.named_children:
            if node.type != "import":
                continue
            qualified = next(
                (n for n in node.named_children if n.type == "qualified_identifier"), None
            )
            if not qualified:
                continue
            if any(n.type == "*" for n in node.children):
                stars.append((qualified.text.decode(), node.start_point.row + 1))
                continue
            full_name = qualified.text.decode()
            alias = next(
                (n.text.decode() for n in node.named_children if n.type == "identifier"), None
            )
            local_name = alias or full_name.rsplit(".", 1)[-1]
            aliases.setdefault(local_name, []).append((full_name, node.start_point.row + 1))
        imports[path] = aliases
        star_imports[path] = stars

    # Unparsed declarations remain ambiguity barriers under the shared parse budget.
    # This lexical pass never establishes a call edge.
    unresolved = set()
    unresolved_classifiers = set()
    declaration_pattern = re.compile(
        rb"\b(?:fun\s+(?:<[^>]*>\s*)?(?:[\w?.<>]+\s*\.\s*)?|(?:val|var)\s+)"
        rb"([A-Za-z_][A-Za-z_0-9]*)"
    )
    for path, data in contents.items():
        if not path.endswith((".kt", ".kts")) or path in roots:
            continue
        package_match = re.search(rb"(?m)^\s*package\s+([\w.]+)", data)
        package = package_match[1].decode() if package_match else ""
        unresolved.update(
            (package, match[1].decode()) for match in declaration_pattern.finditer(data)
        )
        unresolved_classifiers.update(
            (package, match[1].decode())
            for match in re.finditer(rb"\b(?:class|object|interface|typealias)\s+(\w+)", data)
        )
    by_package_name = {}
    for path, declarations in declared.items():
        for (owner, name), nodes in declarations.items():
            if not owner:
                by_package_name.setdefault((packages[path], name), []).extend(
                    (path, node) for node in nodes
                )

    def inherited_member_status(path, owner, name, visited=None):
        """Return whether a member exists and whether any superclass is unresolved."""
        visited = set() if visited is None else visited
        current = (path, owner)
        if current in visited:
            return False, True
        visited.add(current)
        unresolved_supertype = False
        for supertype in supertypes.get(current, ()):
            package_name, _, type_name = supertype.rpartition(".")
            if not package_name:
                bindings = imports[path].get(type_name, [])
                if len(bindings) == 1:
                    package_name, _, type_name = bindings[0][0].rpartition(".")
                elif len(bindings) > 1:
                    unresolved_supertype = True
                    continue
                else:
                    package_name = packages[path]
            bases = classifiers.get((package_name, type_name), ())
            if len(bases) != 1:
                unresolved_supertype = True
                continue
            base_path, base_node = bases[0]
            if base_node.type not in {
                "class_declaration",
                "object_declaration",
                "interface_declaration",
            }:
                unresolved_supertype = True
                continue
            if declared[base_path].get((type_name, name)):
                return True, unresolved_supertype
            found, unresolved = inherited_member_status(base_path, type_name, name, visited)
            if found:
                return True, unresolved_supertype or unresolved
            unresolved_supertype |= unresolved
        return False, unresolved_supertype

    edges = []
    for path, root in roots.items():
        local_defs = [(symbol, node) for (p, _), (symbol, node) in definitions.items() if p == path]
        by_node = {node.id: symbol for symbol, node in local_defs}
        shadowed = {}
        for _symbol, node in local_defs:
            shadowed[node.id] = {
                _identifier(child)
                if child.type == "function_declaration"
                else child.named_children[0].text.decode()
                for child in _nodes(node)
                if child.type
                in {"parameter", "variable_declaration", "function_declaration", "catch_block"}
                and child != node
                and child.named_children
            }
        for call in _nodes(root):
            if call.type != "call_expression" or not call.named_children:
                continue
            callee = call.named_children[0]
            name = ""
            owner = None
            receiver_name = None
            receiver_property = None
            if callee.type == "identifier":
                name = callee.text.decode()
            elif callee.type == "navigation_expression" and len(callee.named_children) >= 2:
                receiver, member = callee.named_children[0], callee.named_children[-1]
                if member.type != "identifier":
                    continue
                if (
                    receiver.type == "navigation_expression"
                    and len(receiver.named_children) == 2
                    and all(n.type == "identifier" for n in receiver.named_children)
                ):
                    owner = "companion_instance"
                    receiver_name = receiver.named_children[0].text.decode()
                    receiver_property = receiver.named_children[1].text.decode()
                elif receiver.type in {"this_expression", "identifier"}:
                    owner = "this" if receiver.type == "this_expression" else "object"
                    if owner == "object":
                        receiver_name = receiver.text.decode()
                else:
                    continue
                name = member.text.decode()
            else:
                continue
            caller_node = call.parent
            uncertain_receiver = False
            while caller_node and caller_node.type != "function_declaration":
                if caller_node.type in {"lambda_literal", "object_literal", "class_declaration"}:
                    uncertain_receiver = True
                caller_node = caller_node.parent
            caller = by_node.get(caller_node.id) if caller_node else None
            if not caller or not name or uncertain_receiver:
                continue
            if owner == "this" and (not caller.owner or receiver.named_children):
                continue
            if owner is None and name in shadowed[caller_node.id]:
                continue
            candidates = declared[path].get((caller.owner, name), []) if caller.owner else []
            target_path = path
            imported = None
            uncertain_supertype = False
            if owner in {"object", "companion_instance"}:
                package_declarations = by_package_name.get((packages[path], receiver_name), [])
                package_property = any(
                    node.type == "variable_declaration" for _, node in package_declarations
                )
                if (
                    receiver_name in shadowed[caller_node.id]
                    or declared[path].get((caller.owner, receiver_name))
                    or declared[path].get(("", receiver_name))
                    or package_property
                    or (path, caller.owner) in inherited_owners
                ):
                    continue
                bindings = imports[path].get(receiver_name, [])
                if len(bindings) > 1:
                    continue
                package_name, object_name = packages[path], receiver_name
                if bindings:
                    imported = bindings[0]
                    package_name, _, object_name = imported[0].rpartition(".")
                elif (
                    owner == "object"
                    and not classifiers.get((package_name, object_name))
                    and star_imports[path]
                ):
                    star_packages = {package for package, _line in star_imports[path]}
                    star_objects = []
                    blocked = False
                    for star_package in star_packages:
                        if (star_package, object_name) in unresolved_classifiers or (
                            star_package,
                            object_name,
                        ) in unresolved:
                            blocked = True
                        package_declarations = by_package_name.get((star_package, object_name), [])
                        if any(
                            node.type == "variable_declaration"
                            for _candidate_path, node in package_declarations
                        ):
                            blocked = True
                        objects_in_package = classifiers.get((star_package, object_name), [])
                        if any(
                            node.type != "object_declaration"
                            for _candidate_path, node in objects_in_package
                        ):
                            blocked = True
                        star_objects.extend(objects_in_package)
                    unique_objects = {
                        (candidate_path, node.id): (candidate_path, node)
                        for candidate_path, node in star_objects
                    }
                    if blocked or len(unique_objects) != 1:
                        continue
                    target_path, object_node = next(iter(unique_objects.values()))
                    package_name = packages[target_path]
                    import_line = next(
                        line for package, line in star_imports[path] if package == package_name
                    )
                    imported = (f"{package_name}.*", import_line)
                if (package_name, object_name) in unresolved_classifiers or (
                    package_name,
                    object_name,
                ) in unresolved:
                    continue
                objects = classifiers.get((package_name, object_name), [])
                if len(objects) != 1:
                    continue
                target_path, object_node = objects[0]
                if owner == "companion_instance":
                    properties = []
                    for candidate in declared[target_path].get(
                        (object_name, receiver_property), []
                    ):
                        property_node = candidate.parent
                        property_body = property_node.parent if property_node else None
                        companion = property_body.parent if property_body else None
                        if (
                            candidate.type == "variable_declaration"
                            and property_node
                            and property_node.type == "property_declaration"
                            and companion
                            and companion.type == "companion_object"
                        ):
                            properties.append((candidate, property_node))
                    if len(properties) != 1:
                        continue
                    property_variable, property_node = properties[0]
                    property_type = next(
                        (
                            n
                            for n in property_variable.named_children
                            if n.type == "user_type"
                        ),
                        None,
                    )
                    if property_type is None or property_type.text.decode() != object_name:
                        continue
                    property_modifiers = next(
                        (
                            n
                            for n in property_node.named_children
                            if n.type == "modifiers"
                        ),
                        None,
                    )
                    if (
                        (target_path != path or caller.owner != object_name)
                        and property_modifiers
                        and any(n.text == b"private" for n in _nodes(property_modifiers))
                    ):
                        continue
                elif object_node.type != "object_declaration":
                    continue
                modifiers = next(
                    (n for n in object_node.named_children if n.type == "modifiers"), None
                )
                if (
                    target_path != path
                    and modifiers
                    and any(n.text == b"private" for n in _nodes(modifiers))
                ):
                    continue
                candidates = declared[target_path].get((object_name, name), [])
                if any((target_path, node.id) in private for node in candidates) and (
                    target_path != path or caller.owner != object_name
                ):
                    continue
            elif not candidates and owner != "this":
                bindings = imports[path].get(name, [])
                if (path, caller.owner) in inherited_owners:
                    inherited_member, uncertain_supertype = inherited_member_status(
                        path, caller.owner, name
                    )
                    # A wildcard import can still provide a unique top-level
                    # candidate. The package-level resolution below checks all
                    # imported packages and rejects competing declarations.
                    unique_explicit_import = len(bindings) == 1
                    possible_star_import = not bindings and bool(star_imports[path])
                    if inherited_member or not (unique_explicit_import or possible_star_import):
                        continue
                if len(bindings) > 1:
                    continue
                package_name, target_name = packages[path], name
                if bindings:
                    imported = bindings[0]
                    package_name, _, target_name = imported[0].rpartition(".")
                if (package_name, target_name) in unresolved:
                    continue
                visible = [
                    (other_path, node)
                    for other_path, node in by_package_name.get((package_name, target_name), [])
                    if other_path == path or (other_path, node.id) not in private
                ]
                if len(visible) == 1:
                    target_path, target_node = visible[0]
                    candidates = [target_node]
                elif not bindings and not visible and star_imports[path]:
                    star_packages = {package for package, _line in star_imports[path]}
                    star_candidates = []
                    blocked = False
                    for star_package in star_packages:
                        if (star_package, name) in unresolved:
                            blocked = True
                        declarations = by_package_name.get((star_package, name), [])
                        if any(
                            node.type != "function_declaration"
                            for candidate_path, node in declarations
                            if candidate_path == path or (candidate_path, node.id) not in private
                        ):
                            blocked = True
                        star_candidates.extend(
                            (candidate_path, node)
                            for candidate_path, node in declarations
                            if node.type == "function_declaration"
                            and (candidate_path == path or (candidate_path, node.id) not in private)
                        )
                    unique_candidates = {
                        (candidate_path, node.id): (candidate_path, node)
                        for candidate_path, node in star_candidates
                    }
                    if blocked or len(unique_candidates) != 1:
                        continue
                    target_path, target_node = next(iter(unique_candidates.values()))
                    candidates = [target_node]
                    import_package = packages[target_path]
                    import_line = next(
                        line for package, line in star_imports[path] if package == import_package
                    )
                    imported = (f"{import_package}.*", import_line)
            if len(candidates) != 1:
                continue
            target = definitions.get((target_path, candidates[0].id))
            if not target:
                continue
            callee_symbol = target[0]
            if caller == callee_symbol:
                continue
            details = {
                "binding": (
                    "kotlin_companion_instance"
                    if owner == "companion_instance"
                    else "kotlin_direct"
                ),
                "call_byte_column": call.start_point.column + 1,
            }
            if uncertain_supertype:
                details["resolution"] = "lexical_candidate"
                details["supertype_resolution"] = "unknown"
            if imported:
                full_name, import_line = imported
                details["import_line"] = import_line
                details["imported"] = full_name
            edges.append((caller, callee_symbol, call.start_point.row + 1, details))
    return edges


def _matches(path: str, pattern: str) -> bool:
    return fnmatchcase(path, pattern) or (
        pattern.startswith("**/") and fnmatchcase(path, pattern[3:])
    )


def _direct_references(root, definitions, imports):
    # Exclude names with non-call uses, including parameter/local shadowing.
    # Direct this-method calls are scoped to the caller's own declaration.
    functions = {s.name: node.child_by_field_name("name") for s, node in definitions if not s.owner}
    names = {**functions, **imports}
    invalid = set(functions) & set(imports)
    calls = []
    for node in _nodes(root):
        if node.type == "member_expression":
            receiver = node.child_by_field_name("object")
            member = node.child_by_field_name("property")
            if not receiver or receiver.type != "this" or not member:
                continue
            if any(c.type in {"optional_chain", "?."} for c in node.children):
                continue
            key = member.text.decode(errors="replace")
            local = False
        elif node.type in {
            "identifier",
            "shorthand_property_identifier_pattern",
            "shorthand_property_identifier",
        }:
            key = node.text.decode(errors="replace")
            if key not in names or node == names[key]:
                continue
            local = True
        else:
            continue
        context = _caller(node)
        if not context or any(c.type in {"optional_chain", "?."} for c in node.parent.children):
            if local:
                invalid.add(key)
            continue
        calls.append((node, context, key, local))
    return [call for call in calls if not call[3] or call[2] not in invalid]


def _namespace_calls(defs, by_node):
    """Resolve bare sibling calls only inside their declaring namespace."""
    scopes = {}
    for symbol, node in defs:
        if symbol.namespace:
            block = node.parent
            if block.type == "export_statement":
                block = block.parent
            scopes.setdefault(block, {})[symbol.name.encode()] = (symbol, node)
    for block, members in scopes.items():
        declarations = [(fn.child_by_field_name("name"),) for _, fn in members.values()]
        for node, (method, details), _ in _function_references(
            block, declarations, namespace_local=True
        ):
            if any(n.type in {"optional_chain", "?."} for n in node.parent.children):
                continue
            caller = by_node.get(method.id)
            callee, declaration = members[node.text]
            if (
                not caller
                or not caller.namespace
                or caller.owner != callee.owner
                or caller == callee
            ):
                continue
            yield (
                caller,
                callee,
                node.start_point.row + 1,
                {
                    **details,
                    "binding": "namespace_local",
                    "exported": declaration.parent.type == "export_statement",
                    "call_byte_column": node.start_point.column + 1,
                },
            )


def _attach_component_overflow(direct, sites, remaining):
    """Keep the ordinary prefix. A unique overflow edge can share its parent."""
    parents = {}
    for row in direct:
        if "struct_name" in row and not row.keys() & {"event", "callback_line", "caller_kind"}:
            key = (row["path"], row["struct_name"], row["name"], row["start_line"])
            parents.setdefault(key, row)
    separate = []
    for site in sites:
        single = site.pop("_single", False)
        if single and len(separate) >= remaining:
            parent = parents.pop(
                (site["path"], site["struct_name"], site["callee"], site["callee_line"]), None
            )
            if parent and site["start_line"] != parent["start_line"]:
                parent["component_site"] = {
                    k: v
                    for k, v in site.items()
                    if k not in {"path", "struct_name", "callee", "callee_line", "hop"}
                }
                continue
        separate.append(site)
    return separate


def _pack_callee_sites(edges, capacity):
    """Prevent frequent calls from displacing other targets in dense methods.

    Keep the existing location-by-location interface for a single target.
    Each position keeps its own byte column and object callback coordinates.
    Imports, aliases, callback properties, guards and receiver states must match.
    """
    if len(edges) <= capacity or len({edge[1] for edge in edges}) < 2:
        return edges
    latest = {}
    first, overflow = [], []
    for caller, callee, line, details in edges:
        if "call_byte_column" not in details or "additional_sites" in details:
            first.append((caller, callee, line, details))
            continue
        context = dict(details)
        site = {"call_line": line, "call_byte_column": context.pop("call_byte_column")}
        if "callback_property" in context:
            for field in ("registration_line", "property_line", "callback_line"):
                site[field] = context.pop(field)
        key = (caller, callee, json.dumps(context, sort_keys=True))
        group = latest.get(key)
        if group is not None and len(group.get("additional_sites", ())) < 5:
            group.setdefault("additional_sites", []).append(site)
        else:
            latest[key] = dict(details)
            (first if group is None else overflow).append((caller, callee, line, latest[key]))
    return first + overflow


def _prioritize_factory_calls(edges, cap):
    """Keep terminal methods visible when many calls share the same accessor."""
    if len(edges) <= cap or not any(e[3].get("binding") == "factory_return" for e in edges):
        return edges
    accessors = {
        (caller, callee.path, callee.owner, details["factory"])
        for caller, callee, _, details in edges
        if details.get("binding") == "factory_return"
    }
    # Preserve distinct lexical contexts. A callback, guard or import change
    # must not be attributed to other uses of this method.
    grouped = {}
    choices = []
    for caller, callee, line, details in edges:
        repeated = False
        if details.get("binding") == "factory_return":
            context = {k: v for k, v in details.items() if k not in {"call_line", "receiver_line"}}
            key = (caller, callee, json.dumps(context, sort_keys=True))
            if key in grouped:
                first = grouped[key]
                sites = first.setdefault("additional_sites", [])
                if len(sites) < 5:
                    sites.append({"receiver_line": details["receiver_line"], "call_line": line})
                    continue
                repeated = True
            else:
                details = grouped[key] = dict(details)
        accessor = (caller, callee.path, callee.owner, callee.name) in accessors
        choices.append((accessor or repeated, caller, callee, line, details))
    choices.sort(key=lambda e: (e[0], e[3]))
    return [(caller, callee, line, details) for _, caller, callee, line, details in choices]


class BuiltinIndex:
    """Store only bounded symbol metadata. Never retain trees or workspace bytes."""

    def __init__(self, project: str):
        self.project = project
        self.known: dict[str, Symbol] = {}
        self.grammar = "arkts" if grammar.ARKTS_LANGUAGE else "typescript"

    def _remember(self, symbols):
        for symbol in symbols:
            self.known[symbol.qn] = symbol
            if len(self.known) > 3200:
                self.known.pop(next(iter(self.known)))

    async def discover(self, contents, args, max_chars):
        report, parse = snapshot_parser(contents, recover_styles=True)
        report.pop("locations")
        path = args.get("file_path")
        query = args.get("query", "").casefold()
        limit = args["limit"]
        allowed = set(args.get("allowed_files") or [])
        matches = []
        if path and (path not in contents or not path.endswith(BUILTIN_EXTENSIONS)):
            raise CodeIndexUnavailable("code_index_unsupported: use text search for this file")
        for i, file in enumerate([path] if path else contents):
            if i % 100 == 0:
                await anyio.lowlevel.checkpoint()
            if not file.endswith(BUILTIN_EXTENSIONS):
                continue
            if not path and allowed and file not in allowed:
                continue
            if not path and (
                not _matches(file, args["file_pattern"])
                or query.encode() not in contents[file].lower()
            ):
                continue
            root = parse(file)
            if not root:
                continue
            for symbol, _ in _definitions(root, file, self.project):
                if not query or query in symbol.name.casefold():
                    matches.append(symbol)
        matches.sort(key=lambda s: (s.name.casefold() != query, s.initializer, s.path, s.start))
        selected = matches[:limit]
        page = {
            "cols": COLS if path else [*COLS, "file"],
            "rows": [s.row() if path else [*s.row(), s.path] for s in selected],
            "returned": len(selected),
            "has_more": len(matches) > limit,
            "projection": "callables_and_initializers"
            if any(s.initializer for s in selected)
            else "callables_only",
            "search_scope": (
                "callables_and_field_initializers_only; "
                "class/type declarations are not indexed"
            ),
            "scan": report,
        }
        if path:
            page["file_path"] = path
        if selected:
            page["next_action"] = (
                "Copy the exact qn from a row into trace_code_path.function_name; "
                "read_project_file before treating navigation as source evidence."
            )
        elif path and report.get("parse_errors"):
            page["empty_result_hint"] = (
                "No callable declarations were extracted and parse_errors > 0: "
                "this file's syntax may be unsupported or only partially parsed "
                "(for example Objective-C++ mixed with C++). This does not mean the "
                "file or method is absent. Use search_project_text and "
                "read_project_file to inspect the source directly."
            )
        elif path:
            page["empty_result_hint"] = (
                "No callable declaration matched in this file. Outlines cover functions, "
                "methods, constructors and field initializers, not class/type "
                "declarations. Use search_project_text and read_project_file to "
                "inspect the file directly."
            )
        else:
            page["empty_result_hint"] = (
                "No callable symbol matched the query/file_pattern. "
                "search_code_symbols indexes callable declarations (functions, methods, "
                "constructors, field initializers) only; it does not index "
                "class/interface/struct/enum declarations. An empty result does not mean "
                "the class or file is absent. Use search_project_text (for example "
                "'class LocalCache' or a file/interface name) to locate the file, then "
                "get_code_outline to list callables and get exact qn values before "
                "trace_code_path."
            )
        # Keep a usable prefix when long names would otherwise drop the entire page.
        while page["rows"] and len(json.dumps(page, ensure_ascii=False)) > max_chars:
            page["rows"].pop()
            page.update(has_more=True, returned=len(page["rows"]), limited_by="output_budget")
        self._remember(selected[: page["returned"]])
        return page

    async def _edges(self, file, contents, parse, outbound, sources_in_file, packages):
        root = parse(file)
        if not root:
            return []
        defs = _definitions(root, file, self.project, include_local=True)
        by_node = {node.id: s for s, node in defs}
        by_name = {(s.owner, s.name): s for s, _ in defs if not s.initializer}
        bindings = (
            list(_bindings(root, file, contents, None, packages if outbound else None))
            if b"import" in root.text
            else []
        )
        aliases = Counter(local.text for local, *_ in bindings)
        imports = {local.text.decode(): local for local, *_ in bindings}
        sources = {
            local.text.decode(): (module, name, start, js, route)
            for local, module, name, start, _, js, route in bindings
            if aliases[local.text] == 1
        }
        resolved = {}
        edges = []
        for node, (method, details), name, local in _direct_references(root, defs, imports):
            caller = by_node.get(method.id)
            if not caller or (not local and (not caller.owner or caller.namespace)):
                continue
            if outbound and caller not in sources_in_file:
                continue
            callee = by_name.get(("" if local else caller.owner, name))
            extra = {"call_byte_column": node.start_point.column + 1}
            if local and name in sources:
                module, original, line, js, route = sources[name]
                if not outbound and module != file:
                    continue
                if name not in resolved:
                    other = parse(module)
                    exported = other and _exported_function(other, original)
                    resolved[name] = (
                        next(
                            (
                                s
                                for s, n in _definitions(other, module, self.project)
                                if n == exported
                            ),
                            None,
                        )
                        if exported
                        else None
                    )
                callee = resolved[name]
                extra["import_line"] = line
                if route:
                    extra.update(package_route=route, local=name, imported=original.decode())
                if js:
                    extra["resolution"] = "js_to_ts_candidate"
            if not local and callee and caller.static != callee.static:
                continue
            if callee and caller != callee:
                edges.append((caller, callee, node.start_point.row + 1, {**details, **extra}))
        for edge in _namespace_calls(defs, by_node):
            if not outbound or edge[0] in sources_in_file:
                edges.append(edge)
        # Class.method() may refer to a local class or an imported alias.
        classes = {
            owner.child_by_field_name("name").text: owner.child_by_field_name("name")
            for stmt in root.named_children
            if (owner := stmt.child_by_field_name("declaration") or stmt).type
            == "class_declaration"
            and _identifier(owner)
        }
        classes.update({local.text: local for local, *_ in bindings})
        modules = {}
        subclasses = {}
        inherited = {}

        def inherited_target(module, original, key, other):
            if module not in subclasses:
                subclasses[module] = _derived_classes(other, module, contents)
            edge = (module, original, key)
            if edge not in inherited:
                match = _inherited_member(subclasses[module].get(original), key, parse)
                inherited[edge] = None
                if match:
                    base, method_node, info = match
                    resolved_base = next(
                        (
                            s
                            for s, n in _definitions(parse(base), base, self.project)
                            if n == method_node and s.static
                        ),
                        None,
                    )
                    if resolved_base:
                        inherited[edge] = (resolved_base, info)
            return inherited[edge]

        imports_by_name = {b[0].text: b for b in bindings}
        for node, (method, details), key in _static_references(root, classes, initializers=True):
            caller = by_node.get(method.id)
            if not caller or (outbound and caller not in sources_in_file):
                continue
            alias = node.text.decode()
            extra = {
                "binding": "static_method",
                "local": alias,
                "method": key.decode(),
                "call_byte_column": node.start_point.column + 1,
            }
            if node.text in imports_by_name:
                _, module, original, start, end, js, route = imports_by_name[node.text]
                if not outbound and module != file:
                    continue
                if module not in modules:
                    other = parse(module)
                    modules[module] = (
                        other,
                        {
                            n.id: s
                            for s, n in _definitions(other, module, self.project)
                            if s.static or s.namespace
                        }
                        if other
                        else {},
                        _namespace_functions(other) if other else {},
                    )
                other, symbols, namespaces = modules[module]
                member = other and _exported_member(other, original, key)
                if not member and (original, key) in namespaces:
                    member = namespaces[original, key]
                    extra.update(_namespace_target(member))
                callee = member and symbols.get(member.id)
                if (
                    outbound
                    and other
                    and not member
                    and original != b"default"
                    and (match := inherited_target(module, original, key, other))
                ):
                    callee, info = match
                    extra.update(info)
                extra.update(imported=original.decode(), import_line=start, import_end_line=end)
                if route:
                    extra["package_route"] = route
                if original == b"default" and callee:
                    extra.update(_default_details(member))
                if js:
                    extra["resolution"] = "js_to_ts_candidate"
            else:
                callee = by_name.get((alias, key.decode()))
                if (
                    outbound
                    and not callee
                    and (match := inherited_target(file, node.text, key, root))
                ):
                    callee, info = match
                    extra.update(_local_inheritance(info, node.text))
            if callee and (callee.static or callee.namespace) and caller != callee:
                edges.append((caller, callee, node.start_point.row + 1, {**details, **extra}))
        if outbound:
            caller_ids = {node.id for symbol, node in defs if symbol in sources_in_file}
            instances = {}
            for caller, declaration, site in receiver_edges(root, bindings, caller_ids, parse):
                module = site["path"]
                if module not in instances:
                    instances[module] = {
                        n.id: s
                        for s, n in _definitions(parse(module), module, self.project)
                        if not s.static and not s.initializer
                    }
                callee = instances[module].get(declaration.id)
                if callee:
                    edges.append((by_node[caller.id], callee, site["call_line"], site))
        return edges

    async def trace(self, contents, args):
        target = self.known.get(args["function_name"])
        if not target:
            raise CodeIndexUnavailable(
                "code_index_symbol_not_found: function_name must be the exact qn returned by "
                "search_code_symbols or get_code_outline in this session; bare method names and "
                "file names are not accepted. For a file call get_code_outline(relative_path=...); "
                "otherwise call search_code_symbols(query=...) and copy its qn."
            )
        if target.initializer and args["direction"] != "outbound":
            raise CodeIndexUnavailable(
                "code_index_unsupported: field initializers only support outbound navigation"
            )
        # A user-named caller can otherwise fall beyond the scan or
        # candidate limit. Change only iteration order within the snapshot.
        preferred = args.get("preferred_caller")
        kotlin = target.path.endswith((".kt", ".kts"))
        swift = target.path.endswith(".swift")
        java = target.path.endswith(".java")
        objc = target.path.endswith((".m", ".mm"))
        direct_language = kotlin or swift or java or objc
        if preferred in contents and not kotlin:
            contents = {preferred: contents[preferred], **contents}
        report, parse = snapshot_parser(contents, recover_styles=True)
        packages = PackageRoutes(contents, parse, preferred_caller=preferred)
        result = {
            "function": target.qn,
            "locations": [],
            "callees": [],
            "scope": (
                "Direct static candidates only. Relative TypeScript imports require an explicit "
                "export. Kotlin resolves selected top-level and object calls. Swift resolves "
                "selected same-owner self and explicit-type instance receiver calls under an "
                "unverified same-source-set assumption; it does not resolve import/SDK/module "
                "maps or prove dynamic dispatch. Java resolves selected same-package, imported, "
                "static-import and explicitly typed receiver calls under conservative ambiguity "
                "barriers. Objective-C resolves selected self calls and unique class messages. "
                "All edges require source verification and do not prove dispatch."
            ),
        }
        limit = min(6, args["limit"])
        # Hold a bounded set of direct callers under one parse budget. The
        # backend publishes these in separate snapshot-checked responses.
        capacity = 4 * limit if args["direction"] == "inbound" else 0
        if capacity and not target.component:
            report["_direct_capacity"] = capacity
        expand = args.get("expand_components", False) and capacity and not target.component
        if expand:
            report["_expand_components"] = True
        depth = min(args["depth"], 2)
        if depth < args["depth"]:
            report["limited"] = True
        inbound_limit = limit
        if args["direction"] != "outbound":
            # All navigation in this request shares the same parse cache and budget.
            if target.component:
                root = parse(target.path)
                method = next(
                    n for s, n in _definitions(root, target.path, self.project) if s == target
                )
                sites = _method_sites(method, target.path, depth, limit, direct_capacity=capacity)
                result["method_navigation"] = {**sites, "target": target.qn}
                report["limited"] |= sites["limited"]
                inbound_limit = 0
            else:
                if direct_language:
                    # Language-specific calls are emitted by the shared AST edge pass.
                    extra = None
                    key = "import_navigation"
                elif target.owner:
                    is_member = target.static or target.namespace
                    resolve = static_method_callers if is_member else receiver_callers
                    extra = await resolve(
                        contents,
                        target.path,
                        target.qn,
                        f"{target.start}-{target.end}",
                        depth,
                        limit,
                        parser=(report, parse),
                        packages=packages,
                        **({"namespace": True} if target.namespace else {}),
                    )
                    key = "import_navigation" if is_member else "receiver_navigation"
                else:
                    extra = await import_callers(
                        contents,
                        target.path,
                        target.name,
                        depth,
                        limit,
                        parser=(report, parse),
                        packages=packages,
                    )
                    key = "import_navigation"
                report.pop("_direct_capacity", None)
                report.pop("_expand_components", None)
                if extra is not None:
                    sites = extra.pop("method_locations", [])
                    if sites:
                        result["method_navigation"] = {
                            "target": target.qn,
                            "locations": sites,
                            "limited": extra["limited"],
                        }
                    result[key] = {**extra, "target": target.qn}
                    # Inbound component bridges can move to a later page.
                    # Reserve space for local calls before slicing them.
                    reserved = 0 if capacity else len(sites)
                    inbound_limit = max(0, limit - reserved - len(extra["locations"]))
        kotlin_graph = ({}, {})
        if kotlin and target.path in contents:
            root = parse(target.path)
            if root:
                candidates = _kotlin_candidates(
                    contents, target, root, args["direction"], preferred, self.project, depth=depth
                )
                edges = _kotlin_calls(candidates, parse, self.project)
                edges.sort(key=lambda edge: edge[0].path != preferred)
                for edge in edges:
                    kotlin_graph[0].setdefault(edge[1], []).append(edge)
                    kotlin_graph[1].setdefault(edge[0], []).append(edge)
        swift_unresolved = []
        if (swift or java or objc) and target.path in contents:
            if swift:
                edges, swift_unresolved = _swift_calls(
                    contents, parse, self.project, target, args["direction"], depth
                )
            elif java:
                edges = _java_calls(
                    contents, parse, self.project, target, args["direction"], depth
                )
            else:
                edges = _objc_calls(contents, parse, self.project, target.path)
            edges.sort(key=lambda edge: edge[0].path != preferred)
            for edge in edges:
                kotlin_graph[0].setdefault(edge[1], []).append(edge)
                kotlin_graph[1].setdefault(edge[0], []).append(edge)
        for outbound in (False, True):
            if args["direction"] not in {"both", "outbound" if outbound else "inbound"}:
                continue
            cap = limit if outbound else inbound_limit
            if not outbound and target.component:
                continue
            output = result["callees" if outbound else "locations"]
            frontier = [target]
            visited = {target}
            cache = {}
            for hop in range(1, depth + 1):
                # Count direct local and imported calls together before deciding
                # whether second-hop rows can fit. Local edges use the same AST.
                direct = not outbound and capacity and hop == 1
                down = args["direction"] == "outbound" and hop == 1
                hop_cap = capacity if direct else 4 * limit if down else cap
                following = set()
                if outbound:
                    cache.clear()
                for current in frontier:
                    await anyio.lowlevel.checkpoint()
                    if direct_language:
                        edges = kotlin_graph[outbound].get(current, [])
                    else:
                        if current.path not in cache:
                            cache[current.path] = await self._edges(
                                current.path, contents, parse, outbound, frontier, packages
                            )
                        edges = cache[current.path]
                    if outbound:
                        edges = _prioritize_factory_calls(
                            [edge for edge in edges if edge[0] == current], cap - len(output)
                        )
                    if down:
                        edges = _pack_callee_sites(edges, hop_cap)
                    for caller, callee, line, details in edges:
                        source, dest = (caller, callee) if outbound else (callee, caller)
                        if current != source or dest in visited:
                            continue
                        if len(output) >= hop_cap:
                            report["limited"] = True
                            break
                        output.append(
                            {
                                **details,
                                "path": dest.path,
                                "qualified_name": dest.qn,
                                "name": dest.name,
                                "start_line": dest.start,
                                "end_line": dest.end,
                                "call_line": line,
                                "hop": hop,
                                "caller_path": caller.path,
                                "callee": callee.qn,
                            }
                        )
                        if "event" not in details and "callback_line" not in details:
                            following.add(dest)
                        self._remember([dest])
                if down and len(output) > limit:
                    result["callee_page"] = {
                        "scan_incomplete": report["limited"] or bool(report["parse_errors"]),
                    }
                    report["limited"] = True
                    break
                if direct:
                    section = result.get("import_navigation") or result.get("receiver_navigation")
                    external = [r for r in section["locations"] if r["hop"] == 1] if section else []
                    if len(output) + len(external) > limit:
                        # The default direct-only protocol cannot carry bridges.
                        # Expanded traces serialize all parents before their sites.
                        if not expand or len(output) + len(external) >= capacity:
                            if expand and result.get("method_navigation"):
                                report["limited"] = report["method_bridge_limited"] = True
                            result.pop("method_navigation", None)
                        if section:
                            section["locations"] = external
                        break
                    if len(output) > cap:
                        del output[cap:]
                        report["limited"] = True
                        break
                visited.update(following)
                frontier = sorted(following, key=lambda s: s.qn)
        if capacity:
            group = next(
                (
                    key
                    for key in ("import_navigation", "receiver_navigation", "method_navigation")
                    if key in result
                ),
                None,
            )
            remote = result[group]["locations"] if group else []
            total = len(remote) + len(result["locations"])
            methods = result.get("method_navigation") if group != "method_navigation" else None
            if expand and methods and limit < total < capacity:
                methods["locations"] = _attach_component_overflow(
                    remote, methods["locations"], capacity - total
                )
            length = total + (len(methods["locations"]) if methods else 0)
            if length > limit:
                meta = {
                    "scan_incomplete": (
                        length > capacity or report["limited"] or bool(report["parse_errors"])
                    ),
                }
                if total > limit:
                    meta["local_first"] = preferred == target.path
                if methods:
                    if total > limit:
                        meta["direct_count"] = total
                    result["method_page"] = meta
                    report["method_bridge_limited"] = True
                    methods["limited"] = result[group]["limited"] = True
                else:
                    result["caller_page"] = meta
                report["limited"] = True
        result["scan"] = {
            k: report[k]
            for k in (
                "parsed_files",
                "parsed_bytes",
                "parse_errors",
                "limited",
                "ets_grammar",
                "kotlin_grammar",
                "recovered_files",
                "method_bridge_limited",
                "unresolved_component_calls",
            )
            if k in report
        }
        if swift:
            incomplete = report["limited"] or bool(report["parse_errors"])
            items = []
            for item in swift_unresolved[:20]:
                row = {
                    key: value
                    for key, value in item.items()
                    if not key.startswith("_")
                }
                row["scan_incomplete"] = incomplete
                items.append(row)
            result["unresolved"] = items
            result["unresolved_limited"] = len(swift_unresolved) > 20
        return result
