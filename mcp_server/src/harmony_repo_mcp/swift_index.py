"""Swift 同源集模块模型下的有界项目级调用解析。

只解析同源集合内唯一的顶层具体类型和简单同 owner extension；原始文本只用于
候选调度，连边必须以成功 AST 为依据。所有边和诊断都声明同源集假设。
"""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass, field
from typing import Any

from tree_sitter import Node

MODULE_SCOPE = "same_source_set_assumption"
SWIFT_TYPES = {"class_declaration", "struct_declaration", "enum_declaration", "actor_declaration"}
CONCRETE_KINDS = {"class", "struct", "enum", "actor"}
TYPE_NODE_TYPES = {
    "user_type",
    "optional_type",
    "array_type",
    "tuple_type",
    "function_type",
    "opaque_type",
    "existential_type",
    "protocol_composition_type",
    "scoped_type_identifier",
    "generic_type",
}
ACCESS_LEVELS = ("private", "fileprivate", "internal", "public", "open")

_CONCRETE_DECL = re.compile(
    rb"\b(?:class|struct|enum|actor|protocol|typealias)\s+([A-Za-z_$][\w$]*)"
)
_EXTENSION_DECL = re.compile(
    rb"\bextension\s+([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)"
)
_EXPLICIT_IMPORT_DECL = re.compile(
    rb"\bimport\s+(?:class|struct|enum|protocol|typealias)\s+"
    rb"[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\.([A-Za-z_$][\w$]*)\b"
)
_CALL_NAME = re.compile(rb"\b([A-Za-z_$][\w$]*)\s*\(")


def _mask_swift_block_comment(data: bytes, out: bytearray, index: int) -> int:
    length = len(data)
    depth = 1
    out[index] = out[index + 1] = 0x20
    index += 2
    while index < length and depth:
        if data[index] == 0x2F and index + 1 < length and data[index + 1] == 0x2A:
            depth += 1
            out[index] = out[index + 1] = 0x20
            index += 2
        elif data[index] == 0x2A and index + 1 < length and data[index + 1] == 0x2F:
            depth -= 1
            out[index] = out[index + 1] = 0x20
            index += 2
        else:
            if data[index] not in (10, 13):
                out[index] = 0x20
            index += 1
    return index


def _scan_swift_string(data: bytes, out: bytearray, start: int) -> int:
    """跳过 Swift 字符串字面量并返回其后的位置；非字符串起始返回 start。"""
    length = len(data)
    hash_count = 0
    probe = start
    while probe < length and data[probe] == 0x23:
        hash_count += 1
        probe += 1
    if probe >= length or data[probe] != 0x22:
        return start
    multiline = data[probe : probe + 3] == b'"""'
    index = probe + (3 if multiline else 1)
    escape_hashes = b"#" * hash_count
    delimiter = (b'"""' if multiline else b'"') + escape_hashes
    while index < length:
        if data[index] == 0x5C:
            after_hashes = index + 1 + hash_count
            if (
                after_hashes < length
                and data[index + 1 : after_hashes] == escape_hashes
            ):
                if data[after_hashes] == 0x28:
                    # 插值 \(...) / \#(...)：括号内按代码扫描，支持嵌套字符串。
                    index = _scan_swift_code(data, out, after_hashes + 1, True)
                    continue
                index = after_hashes + 1
                continue
        if data.startswith(delimiter, index):
            return index + len(delimiter)
        if not multiline and data[index] in (10, 13):
            return index
        index += 1
    return length


def _scan_swift_regex(data: bytes, start: int) -> int:
    """跳过 Swift 扩展正则字面量 #/.../#（可多个 #），非正则起始返回 start。"""
    length = len(data)
    hash_count = 0
    probe = start
    while probe < length and data[probe] == 0x23:
        hash_count += 1
        probe += 1
    if hash_count == 0 or probe >= length or data[probe] != 0x2F:
        return start
    delimiter = b"/" + b"#" * hash_count
    index = probe + 1
    while index < length:
        if data[index] == 0x5C:
            index += 2 if index + 1 < length else 1
            continue
        if data.startswith(delimiter, index):
            return index + len(delimiter)
        index += 1
    return length


def _scan_swift_code(
    data: bytes, out: bytearray, index: int, interpolation: bool
) -> int:
    length = len(data)
    depth = 1 if interpolation else 0
    while index < length:
        byte = data[index]
        if byte == 0x2F and index + 1 < length and data[index + 1] == 0x2F:
            out[index] = out[index + 1] = 0x20
            index += 2
            while index < length and data[index] not in (10, 13):
                out[index] = 0x20
                index += 1
            continue
        if byte == 0x2F and index + 1 < length and data[index + 1] == 0x2A:
            index = _mask_swift_block_comment(data, out, index)
            continue
        if byte in (0x22, 0x23):
            next_index = _scan_swift_string(data, out, index)
            if next_index > index:
                index = next_index
                continue
            if byte == 0x23:
                next_index = _scan_swift_regex(data, index)
                if next_index > index:
                    index = next_index
                    continue
        if interpolation:
            if byte == 0x28:
                depth += 1
            elif byte == 0x29:
                depth -= 1
                if depth == 0:
                    return index + 1
        index += 1
    return index


def _strip_swift_comments(data: bytes) -> bytes:
    """把注释替换为空白供候选调度使用，保留换行；跳过字符串字面量。

    只影响词法候选枚举，连边仍以 AST 解析结果为准。块注释按 Swift 规则支持嵌套；
    字符串按 Swift 分隔符识别普通/多行以及 # 原始字符串（#、## 等多个 # 定界），
    并递归处理字符串插值中的嵌套字符串。
    """
    out = bytearray(data)
    _scan_swift_code(data, out, 0, False)
    return bytes(out)


def _generic_parameter_names(node: Node) -> set[str]:
    """提取方法或类型声明上的泛型参数名。"""
    names: set[str] = set()
    for child in node.named_children:
        if child.type != "type_parameters":
            continue
        for parameter in child.named_children:
            if parameter.type != "type_parameter":
                continue
            identifier = next(
                (item for item in parameter.named_children if item.type == "type_identifier"),
                None,
            )
            if identifier is not None:
                names.add(identifier.text.decode())
    return names


def _walk(root: Node):
    stack = [root]
    while stack:
        node = stack.pop()
        yield node
        stack.extend(reversed(node.named_children))


def _name(node: Node) -> str:
    name = node.child_by_field_name("name")
    return name.text.decode() if name else ""


def _decl_kind(node: Node) -> str:
    for index, child in enumerate(node.children):
        if node.field_name_for_child(index) == "declaration_kind":
            return child.text.decode()
    return ""


def _modifiers_text(node: Node) -> str:
    return " ".join(
        child.text.decode()
        for child in node.named_children
        if child.type == "modifiers"
    )


def _explicit_access(node: Node) -> str | None:
    text = _modifiers_text(node)
    for level in ACCESS_LEVELS:
        if re.search(r"\b" + level + r"\b", text):
            return level
    return None


def _is_final(node: Node) -> bool:
    return bool(re.search(r"\bfinal\b", _modifiers_text(node)))


def _is_static_method(node: Node) -> bool:
    if any(child.type == "class" for child in node.children):
        return True
    return bool(re.search(r"\b(?:static|class)\b", _modifiers_text(node)))


def _is_overridable_class_method(node: Node) -> bool:
    """区分 `class func`（类型成员且可重写）与 `static func`。"""
    if any(child.type == "class" for child in node.children):
        return True
    return bool(re.search(r"\bclass\b", _modifiers_text(node)))


def _swift_owner(statement: Node) -> str:
    """保留现有 outline/symbol 语义：只接受简单 owner 名称。"""
    if statement.type not in SWIFT_TYPES:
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


def _swift_local_nested_target(name: Node, root: Node) -> bool:
    parts = name.named_children
    if len(parts) < 2 or any(part.type != "type_identifier" for part in parts):
        return False
    declarations = root.named_children
    for part in parts:
        matches = [
            node
            for node in declarations
            if node.type in SWIFT_TYPES
            and (identifier := node.child_by_field_name("name")) is not None
            and identifier.type == "type_identifier"
            and identifier.text == part.text
        ]
        if len(matches) != 1:
            return False
        body = matches[0].child_by_field_name("body")
        declarations = body.named_children if body else []
    return True


def _symbol_dict(node: Node, path: str, project: str, owner: str, name: str) -> dict[str, Any]:
    module = hashlib.sha256(path.encode()).hexdigest()[:32]
    qn = ".".join(filter(None, [project, module, owner, name]))
    return {
        "path": path,
        "name": name,
        "owner": owner,
        "start": node.start_point.row + 1,
        "end": node.end_point.row + 1,
        "qn": qn,
        "static": _is_static_method(node),
    }


def swift_members(root: Node, path: str, project: str):
    """按现有 qn 与字段格式产出定义字典和 AST 节点。"""
    for statement in root.named_children:
        if statement.type == "function_declaration":
            owner, nodes = "", [statement]
        else:
            owner = _swift_owner(statement)
            body = statement.child_by_field_name("body")
            if not owner or not body:
                continue
            nodes = body.named_children
        for node in nodes:
            if node.type != "function_declaration":
                continue
            name_node = node.child_by_field_name("name")
            if not name_node:
                continue
            name = name_node.text.decode()
            yield _symbol_dict(node, path, project, owner, name), node


def swift_definitions(root: Node, path: str, project: str):
    found = list(swift_members(root, path, project))
    counts: dict[str, int] = {}
    for symbol, _ in found:
        counts[symbol["qn"]] = counts.get(symbol["qn"], 0) + 1
    return [(symbol, node) for symbol, node in found if counts[symbol["qn"]] == 1]


def _type_node_from_annotation(node: Node) -> Node | None:
    field = node.child_by_field_name("name")
    if field is not None and field.type in TYPE_NODE_TYPES:
        return field
    for child in node.named_children:
        if child.type in TYPE_NODE_TYPES:
            return child
    return None


def _parameter_parts(node: Node) -> tuple[str, Node | None]:
    local_name = ""
    type_node = None
    for index, child in enumerate(node.children):
        if node.field_name_for_child(index) == "name":
            if child.type == "simple_identifier" and not local_name:
                local_name = child.text.decode()
            elif child.type in TYPE_NODE_TYPES:
                type_node = child
    if not local_name:
        name = node.child_by_field_name("name")
        if name is not None and name.type == "simple_identifier":
            local_name = name.text.decode()
    return local_name, type_node


def _bound_names(node: Node) -> set[str]:
    names: set[str] = set()
    for parent in _walk(node):
        if parent.type == "pattern":
            names.update(
                child.text.decode()
                for child in parent.named_children
                if child.type == "simple_identifier"
            )
        for index, child in enumerate(parent.children):
            if (
                parent.field_name_for_child(index) == "bound_identifier"
                and child.type == "simple_identifier"
            ):
                names.add(child.text.decode())
    return names


def _direct_bound_names(node: Node) -> set[str]:
    names: set[str] = set()
    for index, child in enumerate(node.children):
        field = node.field_name_for_child(index)
        if field == "bound_identifier" and child.type == "simple_identifier":
            names.add(child.text.decode())
        elif field == "condition" and child.type == "pattern":
            names.update(_bound_names(child))
    return names


def _binding_names(node: Node) -> set[str]:
    return _bound_names(node)


def _binding_name(node: Node) -> str:
    names = sorted(_bound_names(node))
    return names[0] if names else ""


def _property_type_node(node: Node) -> Node | None:
    annotation = next(
        (child for child in node.named_children if child.type == "type_annotation"),
        None,
    )
    if annotation is None:
        return None
    return _type_node_from_annotation(annotation)


def _simple_type_from_type_node(node: Node | None) -> tuple[str | None, str | None]:
    """返回 (simple_name, reason)。只接受单层可选包裹的简单 user_type。"""
    if node is None:
        return None, "missing_type_evidence"
    if node.text.count(b"?") + node.text.count(b"!") > 1:
        return None, "unsupported_type_syntax"
    current = node
    if current.type == "optional_type":
        wrapped = current.child_by_field_name("wrapped")
        if wrapped is None:
            named = [c for c in current.named_children if c.type in TYPE_NODE_TYPES]
            wrapped = named[0] if len(named) == 1 else None
        if wrapped is None or wrapped.type == "optional_type":
            return None, "unsupported_type_syntax"
        current = wrapped
    if current.type == "user_type":
        identifiers = [c for c in current.named_children if c.type == "type_identifier"]
        other = [
            c
            for c in current.named_children
            if c.type not in {"type_identifier"}
        ]
        if any(c.type in {"type_arguments", "type_constraints"} for c in other):
            return None, "unsupported_type_syntax"
        if len(identifiers) > 1:
            return None, "module_qualified_type_unresolved"
        if len(identifiers) == 1 and not other:
            return identifiers[0].text.decode(), None
        return None, "unsupported_type_syntax"
    if current.type == "scoped_type_identifier":
        identifiers = [c for c in _walk(current) if c.type == "type_identifier"]
        if len(identifiers) > 1:
            return None, "module_qualified_type_unresolved"
        if len(identifiers) == 1:
            return identifiers[0].text.decode(), None
    return None, "unsupported_type_syntax"


def _schedule_type_name_from_node(node: Node | None) -> str | None:
    if node is None:
        return None
    current = node
    while current.type == "optional_type":
        wrapped = current.child_by_field_name("wrapped")
        if wrapped is None:
            named = [c for c in current.named_children if c.type in TYPE_NODE_TYPES]
            wrapped = named[0] if len(named) == 1 else None
        if wrapped is None:
            return None
        current = wrapped
    if current.type == "user_type":
        identifiers = [c for c in current.named_children if c.type == "type_identifier"]
        if len(identifiers) == 1:
            return identifiers[0].text.decode()
    return None


def _as_type_node(expression: Node) -> tuple[Node | None, str | None]:
    if expression is None or expression.type != "as_expression":
        return None, "missing_type_evidence"
    operator = next(
        (child for child in expression.children if child.type == "as_operator"),
        None,
    )
    text = operator.text.decode() if operator is not None else ""
    if text != "as!":
        return None, "unsupported_type_evidence"
    return expression.child_by_field_name("name"), None


@dataclass
class _TypeDecl:
    path: str
    name: str
    kind: str
    node: Node
    access: str | None


@dataclass
class _Method:
    symbol: dict[str, Any]
    node: Node
    owner: str
    explicit_access: str | None
    extension_access: str | None
    extension_node: Node | None
    source_kind: str = "concrete"


@dataclass
class _Property:
    path: str
    owner: str
    name: str
    node: Node
    explicit_access: str | None
    extension_access: str | None
    extension_node: Node | None
    type_node: Node | None


@dataclass
class _SwiftFile:
    path: str
    root: Node
    has_directive: bool = False
    explicit_imported_types: set[str] = field(default_factory=set)
    owner_names: set[str] = field(default_factory=set)
    referenced_type_names: set[str] = field(default_factory=set)
    methods: list[_Method] = field(default_factory=list)
    properties: list[_Property] = field(default_factory=list)


class _SwiftProject:
    def __init__(self, contents, parse, project):
        self.contents = {
            path: data
            for path, data in contents.items()
            if path.endswith(".swift")
        }
        self.lexical_contents = {
            path: _strip_swift_comments(data)
            for path, data in self.contents.items()
        }
        self.parse = parse
        self.project = project
        self.loaded: dict[str, _SwiftFile | None] = {}
        self.decl_candidates: dict[str, set[str]] = {}
        self.explicit_import_candidates: dict[str, set[str]] = {}
        self.qualified_extensions: dict[str, list[tuple[str, Node]]] = {}
        self.concrete_decls: dict[str, list[_TypeDecl]] = {}
        self.protocol_decls: dict[str, list[_TypeDecl]] = {}
        self.typealias_decls: dict[str, list[tuple[str, Node]]] = {}
        self.methods_by_owner: dict[str, list[_Method]] = {}
        self.properties_by_owner: dict[str, list[_Property]] = {}
        self.failed_decls: set[str] = set()
        self.blocked_owners: set[str] = set()
        self._build_lexical_index()

    def _build_lexical_index(self):
        for path, raw in self.contents.items():
            names = set()
            imported: set[str] = set()
            # 掩码文本减少注释噪声；原始源码兜底，避免词法遗漏 silently 跳过真实声明候选。
            for data in (self.lexical_contents[path], raw):
                names.update(
                    match.group(1).decode() for match in _CONCRETE_DECL.finditer(data)
                )
                for match in _EXTENSION_DECL.finditer(data):
                    names.add(match.group(1).decode().rsplit(".", 1)[-1])
                for match in _EXPLICIT_IMPORT_DECL.finditer(data):
                    imported.add(match.group(1).decode())
            for name in names:
                self.decl_candidates.setdefault(name, set()).add(path)
            for name in imported:
                self.explicit_import_candidates.setdefault(name, set()).add(path)

    def load(self, path: str) -> _SwiftFile | None:
        if path in self.loaded:
            return self.loaded[path]
        self.loaded[path] = None
        if path not in self.contents:
            return None
        root = self.parse(path)
        if root is None or root.has_error:
            return None
        info = _SwiftFile(path=path, root=root)
        info.has_directive = any(node.type == "directive" for node in _walk(root))
        self.loaded[path] = info
        self._extract_file(info)
        return info

    def _extract_file(self, info: _SwiftFile):
        root = info.root
        for statement in root.named_children:
            if statement.type == "import_declaration":
                self._extract_import(statement, info)
            elif statement.type == "class_declaration":
                kind = _decl_kind(statement)
                name_node = statement.child_by_field_name("name")
                if (
                    kind in CONCRETE_KINDS
                    and name_node is not None
                    and name_node.type == "type_identifier"
                ):
                    name = name_node.text.decode()
                    info.owner_names.add(name)
                    self.concrete_decls.setdefault(name, []).append(
                        _TypeDecl(
                            path=info.path,
                            name=name,
                            kind=kind,
                            node=statement,
                            access=_explicit_access(statement),
                        )
                    )
                    self._extract_body_members(info, statement, name, kind, None, None)
                elif kind == "extension" and name_node is not None:
                    self._extract_extension(info, statement, name_node)
            elif statement.type == "protocol_declaration":
                name_node = statement.child_by_field_name("name")
                if name_node is not None and name_node.type == "type_identifier":
                    name = name_node.text.decode()
                    info.owner_names.add(name)
                    self.protocol_decls.setdefault(name, []).append(
                        _TypeDecl(
                            path=info.path,
                            name=name,
                            kind="protocol",
                            node=statement,
                            access=_explicit_access(statement),
                        )
                    )
            elif statement.type == "typealias_declaration":
                name = ""
                for child in statement.named_children:
                    if child.type == "type_identifier":
                        name = child.text.decode()
                        break
                if name:
                    info.owner_names.add(name)
                    self.typealias_decls.setdefault(name, []).append((info.path, statement))
            elif statement.type == "function_declaration":
                name_node = statement.child_by_field_name("name")
                if name_node is not None:
                    symbol = _symbol_dict(
                        statement, info.path, self.project, "", name_node.text.decode()
                    )
                    info.methods.append(
                        _Method(
                            symbol=symbol,
                            node=statement,
                            owner="",
                            explicit_access=_explicit_access(statement),
                            extension_access=None,
                            extension_node=None,
                            source_kind="function",
                        )
                    )
        info.referenced_type_names = self._referenced_type_names(info.root)

    def _extract_import(self, statement: Node, info: _SwiftFile):
        explicit_kind = any(
            child.type in {"class", "struct", "enum", "protocol", "typealias"}
            and not child.is_named
            for child in statement.children
        )
        if not explicit_kind:
            return
        identifier = next(
            (child for child in statement.named_children if child.type == "identifier"),
            None,
        )
        if identifier is not None:
            name = identifier.text.decode().rsplit(".", 1)[-1]
            info.explicit_imported_types.add(name)

    def _extract_extension(self, info: _SwiftFile, statement: Node, name_node: Node):
        has_constraints = any(
            node.type == "type_constraints" for node in statement.named_children
        )
        parts = list(name_node.named_children)
        simple = (
            name_node.type == "user_type"
            and len(parts) == 1
            and parts[0].type == "type_identifier"
            and not has_constraints
        )
        if simple:
            owner = parts[0].text.decode()
            info.owner_names.add(owner)
            self._extract_body_members(
                info,
                statement,
                owner,
                "",
                _explicit_access(statement),
                statement,
            )
            return
        if has_constraints or any(part.type == "type_identifier" for part in parts):
            leaf_parts = [
                part for part in _walk(name_node) if part.type == "type_identifier"
            ]
            if not leaf_parts:
                return
            leaf = leaf_parts[-1].text.decode()
            if _swift_local_nested_target(name_node, info.root):
                return
            self.qualified_extensions.setdefault(leaf, []).append(
                (info.path, statement)
            )
            self.blocked_owners.add(leaf)

    def _extract_body_members(
        self,
        info: _SwiftFile,
        statement: Node,
        owner: str,
        kind: str,
        extension_access: str | None,
        extension_node: Node | None,
    ):
        body = statement.child_by_field_name("body")
        if body is None:
            return
        for child in body.named_children:
            if child.type == "function_declaration":
                name_node = child.child_by_field_name("name")
                if name_node is None:
                    continue
                name = name_node.text.decode()
                symbol = _symbol_dict(child, info.path, self.project, owner, name)
                method = _Method(
                    symbol=symbol,
                    node=child,
                    owner=owner,
                    explicit_access=_explicit_access(child),
                    extension_access=extension_access,
                    extension_node=extension_node,
                    source_kind="concrete" if kind else "extension",
                )
                info.methods.append(method)
                self.methods_by_owner.setdefault(owner, []).append(method)
            elif child.type == "property_declaration":
                names = sorted(_binding_names(child))
                if not names:
                    continue
                for name in names:
                    prop = _Property(
                        path=info.path,
                        owner=owner,
                        name=name,
                        node=child,
                        explicit_access=_explicit_access(child),
                        extension_access=extension_access,
                        extension_node=extension_node,
                        type_node=(
                            _property_type_node(child) if len(names) == 1 else None
                        ),
                    )
                    info.properties.append(prop)
                    self.properties_by_owner.setdefault(owner, []).append(prop)

    def _referenced_type_names(self, root: Node) -> set[str]:
        names: set[str] = set()
        for node in _walk(root):
            if node.type == "type_annotation":
                name = _schedule_type_name_from_node(_type_node_from_annotation(node))
                if name:
                    names.add(name)
            elif node.type in {"parameter", "lambda_parameter"}:
                _, type_node = _parameter_parts(node)
                name = _schedule_type_name_from_node(type_node)
                if name:
                    names.add(name)
            elif node.type == "as_expression":
                type_node, _ = _as_type_node(node)
                name = _schedule_type_name_from_node(type_node)
                if name:
                    names.add(name)
        return names

    def _load_declarations(self, name: str) -> bool:
        if not name:
            return True
        failed = name in self.failed_decls
        for path in sorted(self.decl_candidates.get(name, ())):
            info = self.load(path)
            if info is None:
                failed = True
        if failed:
            self.failed_decls.add(name)
        return not failed

    def _close_types(self):
        while True:
            before = (len(self.loaded), len(self.decl_candidates))
            names: set[str] = set()
            for info in self.loaded.values():
                if info is None:
                    continue
                names.update(info.referenced_type_names)
                names.update(info.owner_names)
            for name in sorted(names):
                self._load_declarations(name)
            after = (len(self.loaded), len(self.decl_candidates))
            if after == before:
                break

    def _load_call_name(self, name: str):
        if not name:
            return
        pattern = re.compile(rb"\b" + re.escape(name.encode()) + rb"\s*\(")
        for path in sorted(self.lexical_contents):
            if path in self.loaded:
                continue
            if pattern.search(self.lexical_contents[path]):
                self.load(path)

    def _owner_blocked(self, owner: str) -> str | None:
        if owner in self.blocked_owners:
            return "module_qualified_type_unresolved"
        if owner in self.failed_decls:
            return None
        # 同 owner 的任意已加载声明/扩展文件含 directive 时整体保守阻断。
        for info in self.loaded.values():
            if info is None or not info.has_directive:
                continue
            if owner in info.owner_names:
                return "conditional_compilation_unsupported"
        return None

    def _explicit_import_present(self, name: str) -> bool:
        for path in sorted(self.explicit_import_candidates.get(name, ())):
            info = self.load(path)
            if info is None:
                return True
            if name in info.explicit_imported_types:
                return True
        return False

    def _resolve_type(self, caller_info: _SwiftFile, name: str):
        if not name:
            return None, "unknown_receiver_type"
        self._load_declarations(name)
        if name in self.blocked_owners:
            return None, "module_qualified_type_unresolved"
        if name in self.failed_decls:
            return None, "unknown_receiver_type"
        concrete = self.concrete_decls.get(name, [])
        protocols = self.protocol_decls.get(name, [])
        aliases = self.typealias_decls.get(name, [])
        if name in caller_info.explicit_imported_types or self._explicit_import_present(name):
            if concrete or protocols or aliases:
                return None, "module_conflict"
            return None, "imported_type_unresolved"
        if len(concrete) > 1:
            return None, "module_conflict"
        if concrete:
            if protocols or aliases:
                return None, "module_conflict"
            decl = concrete[0]
            info = self.loaded.get(decl.path)
            if info is not None and info.has_directive:
                return None, "conditional_compilation_unsupported"
            if self._extension_has_directive(name):
                return None, "conditional_compilation_unsupported"
            return decl, None
        if protocols:
            return None, "protocol_receiver_unsupported"
        if aliases:
            return None, "unsupported_type_syntax"
        if name in self.qualified_extensions:
            return None, "module_qualified_type_unresolved"
        return None, "unknown_receiver_type"

    def _extension_has_directive(self, owner: str) -> bool:
        for method in self.methods_by_owner.get(owner, ()):
            info = self.loaded.get(method.symbol["path"])
            if info is not None and info.has_directive:
                return True
        return False

    def _owner_kind(self, owner: str) -> str:
        decls = self.concrete_decls.get(owner, [])
        if len(decls) == 1:
            return decls[0].kind
        return ""

    def _effective_access(self, explicit: str | None, extension_access: str | None) -> str:
        if explicit is not None:
            return explicit
        if extension_access == "private":
            return "fileprivate"
        if extension_access in {"fileprivate", "internal", "public", "open"}:
            return extension_access
        return "internal"

    def _visibility_error(
        self,
        caller: dict,
        owner: str,
        path: str,
        explicit_access: str | None,
        extension_access: str | None,
    ) -> str | None:
        owner_decls = self.concrete_decls.get(owner, [])
        if len(owner_decls) != 1:
            return "module_conflict" if len(owner_decls) > 1 else "unknown_or_inherited_member"
        type_access = owner_decls[0].access
        if (
            type_access in {"private", "fileprivate"}
            and caller["path"] != owner_decls[0].path
        ):
            return "inaccessible_member"
        access = self._effective_access(explicit_access, extension_access)
        if access == "private":
            if caller["path"] != path or caller["owner"] != owner:
                return "inaccessible_member"
        elif access == "fileprivate" and caller["path"] != path:
            return "inaccessible_member"
        return None

    def _member_error(self, caller: dict, method: _Method) -> str | None:
        info = self.loaded.get(method.symbol["path"])
        if info is not None and info.has_directive:
            return "conditional_compilation_unsupported"
        if len(self.concrete_decls.get(method.owner, [])) != 1:
            return self._visibility_error(
                caller, method.owner, method.symbol["path"], None, None
            )
        return self._visibility_error(
            caller,
            method.owner,
            method.symbol["path"],
            method.explicit_access,
            method.extension_access,
        )

    def _member_visibility_error(self, caller: dict, method: _Method) -> str | None:
        return self._member_error(caller, method)

    def _resolve_member(self, caller: dict, owner: str, name: str):
        methods = [
            method
            for method in self.methods_by_owner.get(owner, ())
            if method.symbol["name"] == name
        ]
        properties = [
            prop
            for prop in self.properties_by_owner.get(owner, ())
            if prop.name == name
        ]
        if len(methods) > 1:
            return None, "ambiguous_member"
        if properties:
            return None, "property_conflict"
        if not methods:
            return None, "unknown_or_inherited_member"
        return methods[0], None

    def _is_virtual(self, method: _Method) -> bool:
        kind = self._owner_kind(method.owner)
        if kind != "class":
            return False
        if method.explicit_access == "private":
            return False
        if method.symbol["static"] and not _is_overridable_class_method(method.node):
            return False
        if _is_final(method.node):
            return False
        owner_decls = self.concrete_decls.get(method.owner, [])
        return not (len(owner_decls) == 1 and _is_final(owner_decls[0].node))

    def _details(self, method: _Method, base: dict[str, Any]) -> dict[str, Any]:
        details = dict(base)
        if self._is_virtual(method):
            details["resolution"] = "lexical_candidate"
            details["dispatch"] = "virtual_candidate"
        return details

    def _local_type_shadow(
        self, caller_node: Node, invocation: Node, type_name: str
    ) -> bool:
        # 方法和所属类型的泛型参数遮蔽同名顶层具体类型。
        scope: Node | None = caller_node
        while scope is not None:
            if (
                scope.type in {"function_declaration"} or scope.type in SWIFT_TYPES
            ) and type_name in _generic_parameter_names(scope):
                return True
            scope = scope.parent
        owner = caller_node.parent
        while owner is not None and owner.type not in SWIFT_TYPES:
            owner = owner.parent
        if owner is not None:
            owner_body = owner.child_by_field_name("body")
            if owner_body is not None:
                for child in owner_body.named_children:
                    if child.type in SWIFT_TYPES:
                        name = child.child_by_field_name("name")
                        if (
                            name is not None
                            and name.type == "type_identifier"
                            and name.text.decode() == type_name
                        ):
                            return True
                    elif child.type == "typealias_declaration":
                        name_node = next(
                            (c for c in child.named_children if c.type == "type_identifier"),
                            None,
                        )
                        if name_node is not None and name_node.text.decode() == type_name:
                            return True
        body = caller_node.child_by_field_name("body")
        if body is None:
            return False
        for node in _walk(body):
            if node.start_byte >= invocation.start_byte:
                continue
            if node.type in SWIFT_TYPES:
                name = node.child_by_field_name("name")
                if (
                    name is not None
                    and name.type == "type_identifier"
                    and name.text.decode() == type_name
                ):
                    return True
            elif node.type == "typealias_declaration":
                name_node = next(
                    (c for c in node.named_children if c.type == "type_identifier"),
                    None,
                )
                if name_node is not None and name_node.text.decode() == type_name:
                    return True
        return False

    def _binding_from_local(self, declaration: Node, identifier: str) -> dict[str, Any]:
        names = _binding_names(declaration)
        if len(names) != 1 or identifier not in names:
            return {"kind": "blocked", "reason": "missing_type_evidence"}
        annotation = next(
            (c for c in declaration.named_children if c.type == "type_annotation"),
            None,
        )
        if annotation is not None:
            return {
                "kind": "typed",
                "type_node": _type_node_from_annotation(annotation),
            }
        value = declaration.child_by_field_name("value")
        if value is not None and value.type == "as_expression":
            type_node, reason = _as_type_node(value)
            if reason:
                return {"kind": "blocked", "reason": reason}
            return {"kind": "typed", "type_node": type_node}
        return {"kind": "blocked", "reason": "missing_type_evidence"}

    def _binding_from_property(self, prop: _Property) -> dict[str, Any]:
        if prop.type_node is None:
            return {"kind": "blocked", "reason": "missing_type_evidence"}
        return {"kind": "typed", "type_node": prop.type_node}

    def _nearest_binding(
        self,
        info: _SwiftFile,
        caller: _Method,
        invocation: Node,
        identifier: str,
    ) -> dict[str, Any] | str:
        # 嵌套局部函数/局部类型内的调用不归属外层 caller。
        scope = invocation.parent
        while scope and scope.type != "function_declaration" and scope.type not in SWIFT_TYPES:
            scope = scope.parent
        if scope is None or scope.id != caller.node.id:
            return "skip"
        if identifier in self._local_type_names(caller.node, invocation):
            return {"kind": "blocked", "reason": "unsupported_type_syntax"}
        current = invocation.parent
        while current is not None:
            if current.type == "lambda_literal":
                capture = next(
                    (c for c in current.named_children if c.type == "capture_list"),
                    None,
                )
                if capture is not None:
                    for item in capture.named_children:
                        if item.type != "capture_list_item":
                            continue
                        name_node = item.child_by_field_name("name")
                        if name_node is not None and name_node.text.decode() == identifier:
                            return {"kind": "blocked", "reason": "missing_type_evidence"}
                lambda_type = current.child_by_field_name("type")
                if lambda_type is not None:
                    for param in _walk(lambda_type):
                        if param.type != "lambda_parameter":
                            continue
                        name_node = param.child_by_field_name("name")
                        if name_node is not None and name_node.text.decode() == identifier:
                            return {"kind": "blocked", "reason": "missing_type_evidence"}
            elif current.type == "function_declaration":
                for param in current.named_children:
                    if param.type != "parameter":
                        continue
                    local_name, type_node = _parameter_parts(param)
                    if local_name == identifier:
                        if type_node is None:
                            return {"kind": "blocked", "reason": "missing_type_evidence"}
                        return {"kind": "typed", "type_node": type_node}
            elif current.type in {"if_statement", "while_statement"}:
                child = invocation
                while child.parent is not None and child.parent.id != current.id:
                    child = child.parent
                if child.type == "statements" and identifier in _direct_bound_names(current):
                    return {"kind": "blocked", "reason": "unsupported_type_evidence"}
            elif current.type == "for_statement":
                child = invocation
                while child.parent is not None and child.parent.id != current.id:
                    child = child.parent
                if child.type == "statements":
                    item = current.child_by_field_name("item")
                    if item is not None and identifier in self._pattern_names(item):
                        has_type = any(
                            node.type in {"user_type", "type_identifier"}
                            for node in _walk(item)
                        )
                        reason = (
                            "unsupported_type_evidence" if has_type else "missing_type_evidence"
                        )
                        return {"kind": "blocked", "reason": reason}
            elif current.type == "catch_block":
                error = current.child_by_field_name("error")
                if error is not None and identifier in self._pattern_names(error):
                    has_type = any(
                        node.type in {"user_type", "type_identifier"}
                        for node in _walk(error)
                        if node is not error
                    )
                    reason = (
                        "unsupported_type_evidence" if has_type else "missing_type_evidence"
                    )
                    return {"kind": "blocked", "reason": reason}
            elif current.type == "switch_entry":
                pattern = next(
                    (c for c in current.named_children if c.type == "switch_pattern"),
                    None,
                )
                if pattern is not None and identifier in self._pattern_names(pattern):
                    has_type = any(
                        node.type in {"user_type", "type_identifier"}
                        for node in _walk(pattern)
                    )
                    reason = (
                        "unsupported_type_evidence" if has_type else "missing_type_evidence"
                    )
                    return {"kind": "blocked", "reason": reason}
            elif current.type == "statements":
                for child in current.named_children:
                    if child.start_byte >= invocation.start_byte:
                        break
                    if (
                        child.type == "property_declaration"
                        and identifier in _binding_names(child)
                    ):
                        return self._binding_from_local(child, identifier)
                    if (
                        child.type == "guard_statement"
                        and identifier in _direct_bound_names(child)
                    ):
                        return {"kind": "blocked", "reason": "unsupported_type_evidence"}
            if current.id == caller.node.id:
                break
            current = current.parent
        if caller.owner:
            properties = [
                prop
                for prop in self.properties_by_owner.get(caller.owner, ())
                if prop.name == identifier
            ]
            if properties:
                if len(properties) > 1:
                    return {"kind": "blocked", "reason": "property_conflict"}
                prop = properties[0]
                visibility = self._visibility_error(
                    caller.symbol,
                    prop.owner,
                    prop.path,
                    prop.explicit_access,
                    prop.extension_access,
                )
                if visibility:
                    return {"kind": "blocked", "reason": visibility}
                return self._binding_from_property(prop)
        return {"kind": "blocked", "reason": "unknown_receiver"}

    def _pattern_names(self, node: Node) -> set[str]:
        return _bound_names(node)

    def _local_type_names(self, caller_node: Node, invocation: Node) -> set[str]:
        body = caller_node.child_by_field_name("body")
        if body is None:
            return set()
        names: set[str] = set()
        for node in _walk(body):
            if node.start_byte >= invocation.start_byte:
                continue
            if node.type in SWIFT_TYPES:
                name = node.child_by_field_name("name")
                if name is not None and name.type == "type_identifier":
                    names.add(name.text.decode())
            elif node.type == "typealias_declaration":
                name = next(
                    (c for c in node.named_children if c.type == "type_identifier"),
                    None,
                )
                if name is not None:
                    names.add(name.text.decode())
        return names

    def _call_parts(self, call: Node):
        if not call.named_children:
            return "", None, None, None
        first = call.named_children[0]
        if first.type == "navigation_expression":
            target = first.child_by_field_name("target")
            suffix = first.child_by_field_name("suffix")
            member = suffix.child_by_field_name("suffix") if suffix is not None else None
            name = member.text.decode() if member is not None else ""
            return name, first, target, member
        if first.type == "simple_identifier":
            return first.text.decode(), None, None, None
        return "", None, None, None

    def _receiver_identifier(self, target: Node | None) -> tuple[str | None, bool]:
        if target is None:
            return None, False
        if target.type == "simple_identifier":
            return target.text.decode(), True
        if target.type == "postfix_expression":
            identifiers = [
                child for child in target.named_children if child.type == "simple_identifier"
            ]
            if len(identifiers) == 1 and len(target.named_children) == 2:
                return identifiers[0].text.decode(), True
        return None, False

    def _collect_calls(self, info: _SwiftFile, caller: _Method):
        for call in _walk(caller.node):
            if call.type != "call_expression":
                continue
            scope = call.parent
            while scope and scope.type != "function_declaration" and scope.type not in SWIFT_TYPES:
                scope = scope.parent
            if scope is None or scope.id != caller.node.id:
                continue
            yield call

    def _build_edges(self):
        edges: list[tuple[dict, dict, int, dict]] = []
        diagnostics: list[dict] = []
        for path in sorted(self.loaded):
            info = self.loaded.get(path)
            if info is None:
                continue
            for caller in info.methods:
                if caller.owner and self._owner_blocked(caller.owner):
                    owner_reason = self._owner_blocked(caller.owner)
                    for call in self._collect_calls(info, caller):
                        callee_name, nav, target, member = self._call_parts(call)
                        if not callee_name:
                            self._unsupported_call_shape(caller, call, diagnostics)
                            continue
                        binding = "swift_unqualified"
                        receiver = None
                        if nav is not None:
                            if target is not None and target.type == "self_expression":
                                binding = "swift_self_candidate"
                                receiver = "self"
                            else:
                                binding = "swift_instance_receiver"
                                receiver, _ = self._receiver_identifier(target)
                                if receiver is None:
                                    self._record_shape_diagnostic(
                                        caller, call, callee_name, target, diagnostics
                                    )
                                    continue
                        diagnostics.append(
                            self._diagnostic(
                                caller, call, callee_name, owner_reason,
                                binding, receiver, None,
                            )
                        )
                    continue
                if info.has_directive:
                    for call in self._collect_calls(info, caller):
                        callee_name, nav, target, member = self._call_parts(call)
                        if not callee_name:
                            continue
                        binding = "swift_unqualified"
                        if nav is not None:
                            binding = (
                                "swift_self_candidate"
                                if target is not None and target.type == "self_expression"
                                else "swift_instance_receiver"
                            )
                        diagnostics.append(
                            self._diagnostic(
                                caller, call, callee_name,
                                "conditional_compilation_unsupported",
                                binding, None, None,
                            )
                        )
                    continue
                for call in self._collect_calls(info, caller):
                    callee_name, nav, target, member = self._call_parts(call)
                    if not callee_name:
                        # 非简单 nav 的括号/链式调用仍作为形态屏障记录。
                        if (
                            call.named_children
                            and call.named_children[0].type == "navigation_expression"
                        ):
                            self._unsupported_call_shape(caller, call, diagnostics)
                        continue
                    if nav is None:
                        diagnostics.append(
                            self._diagnostic(
                                caller, call, callee_name, "unsupported_bare_call",
                                "swift_unqualified", None, None,
                            )
                        )
                        continue
                    if target is not None and target.type == "self_expression":
                        if not caller.owner:
                            continue
                        resolved = self._self_target(caller, callee_name)
                        if isinstance(resolved, str):
                            diagnostics.append(
                                self._diagnostic(
                                    caller, call, callee_name, resolved,
                                    "swift_self_candidate", "self", caller.owner,
                                )
                            )
                            continue
                        method = resolved
                        if (
                            method.symbol["path"] == caller.symbol["path"]
                            and method.symbol["start"] == caller.symbol["start"]
                            and method.symbol["qn"] == caller.symbol["qn"]
                            and method.symbol["name"] == caller.symbol["name"]
                        ):
                            continue
                        details = self._details(
                            method,
                            {
                                "binding": "swift_self_candidate",
                                "module_scope": MODULE_SCOPE,
                                "call_byte_column": call.start_point.column + 1,
                            },
                        )
                        edges.append(
                            (caller.symbol, method.symbol, call.start_point.row + 1, details)
                        )
                        continue
                    receiver_id, simple_shape = self._receiver_identifier(target)
                    if not simple_shape or not receiver_id:
                        self._record_shape_diagnostic(
                            caller, call, callee_name, target, diagnostics
                        )
                        continue
                    binding = self._nearest_binding(info, caller, call, receiver_id)
                    if binding == "skip":
                        continue
                    if binding["kind"] == "blocked":
                        diagnostics.append(
                            self._diagnostic(
                                caller, call, callee_name, binding["reason"],
                                "swift_instance_receiver", receiver_id, None,
                            )
                        )
                        continue
                    type_node = binding.get("type_node")
                    type_name, type_reason = _simple_type_from_type_node(type_node)
                    if type_reason or not type_name:
                        diagnostics.append(
                            self._diagnostic(
                                caller, call, callee_name,
                                type_reason or "unsupported_type_syntax",
                                "swift_instance_receiver", receiver_id, None,
                            )
                        )
                        continue
                    if self._local_type_shadow(caller.node, call, type_name):
                        diagnostics.append(
                            self._diagnostic(
                                caller, call, callee_name, "unsupported_type_syntax",
                                "swift_instance_receiver", receiver_id, type_name,
                            )
                        )
                        continue
                    decl, type_error = self._resolve_type(info, type_name)
                    if type_error or decl is None:
                        diagnostics.append(
                            self._diagnostic(
                                caller, call, callee_name, type_error or "unknown_receiver_type",
                                "swift_instance_receiver", receiver_id, type_name,
                            )
                        )
                        continue
                    method, member_error = self._resolve_member(
                        caller.symbol, decl.name, callee_name
                    )
                    if member_error or method is None:
                        diagnostics.append(
                            self._diagnostic(
                                caller, call, callee_name,
                                member_error or "unknown_or_inherited_member",
                                "swift_instance_receiver", receiver_id, decl.name,
                            )
                        )
                        continue
                    if method.symbol["static"]:
                        diagnostics.append(
                            self._diagnostic(
                                caller, call, callee_name, "static_instance_mismatch",
                                "swift_instance_receiver", receiver_id, decl.name,
                            )
                        )
                        continue
                    visibility_error = self._member_visibility_error(caller.symbol, method)
                    if visibility_error:
                        diagnostics.append(
                            self._diagnostic(
                                caller, call, callee_name, visibility_error,
                                "swift_instance_receiver", receiver_id, decl.name,
                            )
                        )
                        continue
                    details = self._details(
                        method,
                        {
                            "binding": "swift_instance_receiver",
                            "module_scope": MODULE_SCOPE,
                            "receiver": receiver_id,
                            "receiver_type": decl.name,
                            "call_byte_column": call.start_point.column + 1,
                        },
                    )
                    edges.append(
                        (caller.symbol, method.symbol, call.start_point.row + 1, details)
                    )
        return edges, diagnostics

    def _self_target(self, caller: _Method, name: str):
        method, error = self._resolve_member(caller.symbol, caller.owner, name)
        if error or method is None:
            return error or "unknown_or_inherited_member"
        if caller.symbol["static"] != method.symbol["static"]:
            return "static_instance_mismatch"
        visibility_error = self._member_visibility_error(caller.symbol, method)
        if visibility_error:
            return visibility_error
        return method

    def _diagnostic(
        self,
        caller: _Method,
        call: Node,
        callee_name: str,
        reason: str,
        binding: str,
        receiver: str | None,
        receiver_type: str | None,
    ) -> dict[str, Any]:
        return {
            "_caller_qn": caller.symbol["qn"],
            "_caller_start": caller.symbol["start"],
            "caller_path": caller.symbol["path"],
            "call_line": call.start_point.row + 1,
            "caller_qn": caller.symbol["qn"],
            "callee_name": callee_name,
            "reason": reason,
            "binding": binding,
            "receiver": receiver,
            "receiver_type": receiver_type,
            "module_scope": MODULE_SCOPE,
        }

    def _unsupported_call_shape(self, caller, call, diagnostics):
        first = call.named_children[0]
        suffix = (
            first.child_by_field_name("suffix")
            if first.type == "navigation_expression"
            else None
        )
        member = suffix.child_by_field_name("suffix") if suffix is not None else None
        callee_name = member.text.decode() if member is not None else ""
        if callee_name:
            diagnostics.append(
                self._diagnostic(
                    caller, call, callee_name, "unsupported_receiver_shape",
                    "swift_instance_receiver", None, None,
                )
            )

    def _record_shape_diagnostic(self, caller, call, callee_name, target, diagnostics):
        receiver = target.text.decode() if target is not None else None
        diagnostics.append(
            self._diagnostic(
                caller, call, callee_name, "unsupported_receiver_shape",
                "swift_instance_receiver", receiver, None,
            )
        )

    def _filter_diagnostics(self, diagnostics, edges, target: dict, direction: str, depth: int):
        target_qn = target.get("qn", "")
        outbound_qns: set[str] = set()
        if direction in {"outbound", "both"}:
            outbound_qns = {target_qn}
            frontier = {target_qn}
            for _ in range(depth):
                next_frontier = {
                    callee["qn"]
                    for caller, callee, _, _ in edges
                    if caller["qn"] in frontier
                }
                if not next_frontier:
                    break
                outbound_qns.update(next_frontier)
                frontier = next_frontier
        result = []
        for item in diagnostics:
            inbound_match = (
                direction in {"inbound", "both"}
                and item["callee_name"] == target.get("name", "")
            )
            outbound_match = (
                direction in {"outbound", "both"}
                and item["_caller_qn"] in outbound_qns
            )
            if not (inbound_match or outbound_match):
                continue
            result.append(item)
        unique: dict[tuple, dict] = {}
        for item in result:
            key = (
                item["caller_path"],
                item["call_line"],
                item["callee_name"],
                item["reason"],
                item["binding"],
                item["receiver"] or "",
            )
            unique[key] = item
        ordered = sorted(
            unique.values(),
            key=lambda item: (
                item["caller_path"],
                item["call_line"],
                item["callee_name"],
                item["reason"],
                item["binding"],
                item["receiver"] or "",
            ),
        )
        return ordered


def _target_value(target, key: str):
    if isinstance(target, dict):
        return target.get(key)
    return getattr(target, key, None)


def swift_project_calls(contents, parse, project, target, direction, depth):
    """建立有界同源集 Swift 边并返回 edges、definitions 和未解析诊断。"""
    target_data = {
        "path": _target_value(target, "path"),
        "name": _target_value(target, "name"),
        "owner": _target_value(target, "owner"),
        "qn": _target_value(target, "qn"),
    }
    project_index = _SwiftProject(contents, parse, project)
    target_path = target_data["path"]
    if target_path:
        project_index.load(target_path)
    owner = target_data["owner"] or ""
    if owner:
        project_index._load_declarations(owner)
    if direction in {"inbound", "both"}:
        project_index._load_call_name(target_data["name"] or "")
    project_index._close_types()
    for _ in range(max(0, depth - 1)):
        edges, _diagnostics = project_index._build_edges()
        if direction in {"inbound", "both"}:
            current_qns = {target_data["qn"]}
            caller_names = {
                caller["name"]
                for caller, callee, _, _ in edges
                if callee["qn"] in current_qns
            }
            for name in sorted(caller_names):
                project_index._load_call_name(name)
            project_index._close_types()
        if direction == "outbound":
            break
    edges, diagnostics = project_index._build_edges()
    unresolved = project_index._filter_diagnostics(
        diagnostics, edges, target_data, direction, depth
    )
    definitions = []
    for path in sorted(project_index.loaded):
        info = project_index.loaded.get(path)
        if info is None:
            continue
        definitions.extend(swift_definitions(info.root, path, project))
    return edges, definitions, unresolved
