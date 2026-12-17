"""Local HarmonyOS workspace package routes, bounded by the trace parser."""

from __future__ import annotations

import posixpath
import re
from collections import Counter
from functools import cached_property

from tree_sitter import Node

from .import_callers import EXTENSIONS, IDENTIFIER, _module, _module_matches

MANIFEST = "oh-package.json5"
PACKAGE = re.compile(rb"@[A-Za-z0-9_-]+/[A-Za-z0-9_-][A-Za-z0-9_.-]*")
DIRECTORY = re.compile(rb"file:\./([A-Za-z0-9_-]+(?:/[A-Za-z0-9_-]+)*)/?")
ENTRY = re.compile(rb"(?:\./)?([A-Za-z0-9_-]+(?:/[A-Za-z0-9_-]+)*\.(?:ets|ts))")


def _literal(node: Node | None) -> bytes:
    if not node or node.type != "string" or b"\\" in node.text:
        return b""
    return node.text[1:-1]


def _manifest(root: Node | None) -> dict:
    # snapshot_parser wraps the data in a declaration without adding a line.
    # Accept only data literals. Never evaluate a project config or JS expression.
    if not root:
        return {}
    items = [n for n in root.named_children if n.type != "comment"]
    if len(items) != 1 or items[0].type != "lexical_declaration" or items[0].child_count != 2:
        return {}
    value = items[0].named_children[0].child_by_field_name("value")
    if not value or value.type != "object":
        return {}
    objects = {}
    stack = [value]
    while stack:
        node = stack.pop()
        if node.type == "object":
            pairs = {}
            for field in node.named_children:
                if field.type == "comment":
                    continue
                key = field.child_by_field_name("key")
                child = field.child_by_field_name("value")
                if field.type != "pair" or not key or not child:
                    return {}
                name = key.text if key.type == "property_identifier" else _literal(key)
                if not name or name in pairs:
                    return {}
                pairs[name] = child
                stack.append(child)
            objects[node.id] = pairs
        elif node.type == "array":
            stack.extend(node.named_children)
        elif node.type not in {"comment", "string", "number", "true", "false", "null"}:
            return {}
    fields = objects[value.id]
    overrides = fields.get(b"overrides")
    if overrides:
        fields[b"overrides_line"] = overrides.parent.start_point.row + 1
        fields[b"overrides"] = objects.get(overrides.id, {})
    return fields


MAX_STARS = 12


def _exports(root, path, directory, contents):
    """Count all public names, including declarations that cannot form a call."""
    counts = Counter()
    exports = {}
    stars = []
    direct = set()
    for statement in root.named_children:
        if statement.type != "export_statement":
            continue
        decl = statement.child_by_field_name("declaration")
        if decl:
            if any(c.type == "default" for c in statement.children):
                counts[b"default"] += 1
            else:
                entries = decl.named_children if decl.type == "lexical_declaration" else [decl]
                for item in entries:
                    name = item.child_by_field_name("name")
                    if item.type == "comment":
                        continue
                    if not name or not IDENTIFIER.fullmatch(name.text):
                        return None
                    counts[name.text] += 1
                    if decl.type in {
                        "function_declaration",
                        "class_declaration",
                        "internal_module",
                    }:
                        direct.add(name.text)
            continue
        source = statement.child_by_field_name("source")
        # Avoid treating a JS-to-TS resolution hint inside a re-export as
        # a verified declaration. This route only describes exact TS modules.
        specifier = _literal(source)
        module = None
        if specifier and not specifier.endswith(b".js"):
            module = _module(path, source, contents)
        if any(child.type == "*" for child in statement.children):
            stars.append(statement)
            continue
        for clause in statement.named_children:
            if clause.type == "namespace_export":
                for name in clause.named_children:
                    if name.type == "comment":
                        continue
                    public = _literal(name) if name.type == "string" else name.text
                    if not public:
                        return None
                    counts[public] += 1
            if clause.type != "export_clause":
                continue
            for spec in clause.named_children:
                original = spec.child_by_field_name("name")
                if not original:
                    continue
                name = spec.child_by_field_name("alias") or original
                public = _literal(name) if name.type == "string" else name.text
                if not public:
                    return None
                counts[public] += 1
                if (
                    not module
                    or not module.startswith(directory + "/")
                    or not module.endswith(EXTENSIONS)
                    or module == path
                    or statement.end_point.row - statement.start_point.row > 30
                    or not IDENTIFIER.fullmatch(name.text)
                    or not IDENTIFIER.fullmatch(original.text)
                    or b"default" in {original.text, public}
                    or any(c.type == "type" for c in (*statement.children, *spec.children))
                ):
                    continue
                exports[public] = (
                    module,
                    original.text,
                    statement.start_point.row + 1,
                    statement.end_point.row + 1,
                )
    return counts, exports, stars, direct


class _Entry:
    """Resolve explicit exports cheaply. Inspect sibling stars only on demand."""

    def __init__(self, surface, route, directory, contents, parse):
        self.counts, exports, self.stars, _ = surface
        self.route = route
        self.directory = directory
        self.contents = contents
        self.parse = parse
        self.explicit = {
            public: self._edge(public, *data)
            for public, data in exports.items()
            if self.counts[public] == 1
        }

    def _edge(self, public, module, original, start, end, **details):
        return (
            module,
            original,
            {
                **self.route,
                "public_name": public.decode(),
                "reexport_line": start,
                "reexport_end_line": end,
                **details,
            },
        )

    def lookup(self, name, wanted):
        if name == b"default" or not IDENTIFIER.fullmatch(name):
            return None
        if name in self.counts:
            return self.explicit.get(name)
        # Star exports preserve the imported spelling. A reverse query
        # for another name never needs to open these files.
        if wanted and not any(key == name for _, key in wanted):
            return None
        return self.wildcards.get(name)

    @cached_property
    def wildcards(self):
        if not self.stars or len(self.stars) > MAX_STARS:
            return {}
        counts = Counter()
        candidates = {}
        missing = 0
        for statement in self.stars:
            spec = _literal(statement.child_by_field_name("source"))
            start = statement.start_point.row + 1
            end = statement.end_point.row + 1
            if (
                not re.fullmatch(rb"\.\.?/[A-Za-z0-9_./-]{1,240}", spec)
                or spec.endswith(b".js")
                or end - start > 30
                or any(c.type == "type" for c in statement.children)
            ):
                return {}
            entry = self.route["entry"]
            base = posixpath.normpath(posixpath.join(posixpath.dirname(entry), spec.decode()))
            if not base.startswith(self.directory + "/"):
                return {}
            matches = _module_matches(base, self.contents)
            if not matches:
                # Some snapshots omit generated modules. Surface a conditional
                # navigation hint, never a guarantee of an unambiguous export.
                missing += 1
                continue
            if len(matches) != 1 or matches[0] == entry or not matches[0].endswith(EXTENSIONS):
                return {}
            module = matches[0]
            root = self.parse(module)
            surface = root and _exports(root, module, self.directory, self.contents)
            if not surface or surface[2]:
                return {}
            names, _, _, direct = surface
            counts.update(names)
            for name in direct:
                candidates[name] = (module, name, start, end)
        return {
            name: self._edge(name, *data, reexport_kind="star", unresolved_stars=missing)
            for name, data in candidates.items()
            if counts[name] == 1 and name not in self.counts
        }


class _Subpath:
    """A direct import inside the package bypasses the entry's public aliases."""

    def __init__(self, entry, module, suffix):
        self.entry = entry
        self.module = module
        self.suffix = suffix

    @cached_property
    def names(self):
        root = self.entry.parse(self.module)
        surface = root and _exports(root, self.module, self.entry.directory, self.entry.contents)
        if not surface:
            return set()
        counts, _, _, direct = surface
        return {name for name in direct if counts[name] == 1}

    def lookup(self, name, wanted):
        if wanted and (self.module, name) not in wanted:
            return None
        if name in self.names:
            return (
                self.module,
                name,
                {
                    **self.entry.route,
                    "public_name": name.decode(),
                    "subpath": self.suffix,
                },
            )
        return None


class PackageRoutes:
    """Per-query map from a package's public name to one local declaration."""

    def __init__(self, contents, parse, *, preferred_caller=None):
        self.preferred_caller = preferred_caller
        self.contents = contents
        self.parse = parse
        self.entries = {}
        self.subpaths = {}
        self.restricted = set()

    @cached_property
    def directories(self):
        directories = {}
        if MANIFEST in self.contents:
            fields = _manifest(self.parse(MANIFEST))
            for package, node in fields.get(b"overrides", {}).items():
                location = DIRECTORY.fullmatch(_literal(node))
                if (
                    location
                    and PACKAGE.fullmatch(package)
                    and len(package) <= 100
                    and len(location[1]) <= 160
                    and node.parent.start_point.row == node.end_point.row
                ):
                    directories[package] = (
                        location[1].decode(),
                        node.start_point.row + 1,
                        fields[b"overrides_line"],
                    )
        return directories

    def _entry(self, package):
        if package not in self.entries:
            self.entries[package] = self._load(package)
        return self.entries[package]

    def _load(self, package):
        directory, override, block = self.directories[package]
        manifest = directory + "/" + MANIFEST
        if manifest not in self.contents:
            return {}
        fields = _manifest(self.parse(manifest))
        if b"exports" in fields:
            self.restricted.add(package)
        name, main = fields.get(b"name"), fields.get(b"main")
        entry = ENTRY.fullmatch(_literal(main))
        if (
            not entry
            or _literal(name) != package
            or len(entry[1]) > 160
            or any(n.parent.start_point.row != n.end_point.row for n in (name, main))
            or abs(name.start_point.row - main.start_point.row) > 30
        ):
            return {}
        path = directory + "/" + entry[1].decode()
        root = path in self.contents and self.parse(path)
        if not root:
            return {}
        route = {
            "package": package.decode(),
            "override_line": override,
            "overrides_line": block,
            "manifest": manifest,
            "name_line": name.start_point.row + 1,
            "main_line": main.start_point.row + 1,
            "entry": path,
        }
        surface = _exports(root, path, directory, self.contents)
        return _Entry(surface, route, directory, self.contents, self.parse) if surface else None

    def hints(self, targets):
        """A renamed export need not contain the original name in the caller."""
        if not any("/" in module for module, _, _ in targets):
            return
        for package, (directory, _, _) in self.directories.items():
            for module, name, method in targets:
                if module.startswith(directory + "/") and (entry := self._entry(package)):
                    for public, (file, original, _) in entry.explicit.items():
                        if (module, name) == (file, original):
                            yield public, method

    def resolve(self, source, wanted):
        spec = _literal(source)
        if not spec.startswith(b"@"):
            return {}
        package = b"/".join(spec.split(b"/")[:2])
        if package not in self.directories:
            return {}
        directory, _, _ = self.directories[package]
        if wanted and not any(path.startswith(directory + "/") for path, _ in wanted):
            return {}
        entries = self._entry(package)
        if spec == package or not entries:
            return entries
        # An explicit /Index suffix must uniquely resolve to this same entry.
        entry = entries.route["entry"]
        suffix = spec[len(package) :]
        if suffix == ("/" + posixpath.relpath(entry, directory)).encode():
            return entries
        stem = posixpath.splitext(entry)[0]
        if suffix == ("/" + posixpath.relpath(stem, directory)).encode():
            return entries if _module_matches(stem, self.contents) == [entry] else None
        if (
            package in self.restricted
            or len(suffix) > 161
            or not re.fullmatch(rb"/(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_-]+(?:\.(?:ets|ts))?", suffix)
        ):
            return {}
        base = directory + suffix.decode()
        matches = _module_matches(base, self.contents)
        if len(matches) != 1:
            return {}
        module = matches[0]
        # Do not infer directory indexes, emitted JS or declaration files.
        if module not in (base, base + ".ts", base + ".ets") or module == entry:
            return {}
        if spec not in self.subpaths:
            self.subpaths[spec] = _Subpath(entries, module, suffix[1:].decode())
        return self.subpaths[spec]
