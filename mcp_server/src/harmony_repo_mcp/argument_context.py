"""Bounded backward selection of source statements for component call arguments."""

from __future__ import annotations

from typing import Any

from tree_sitter import Node

# Keep the old 3 * 8 line ceiling even when many definitions are one-liners.
MAX_LINES = 24
MAX_RANGES = 6
MAX_NODES = 512
_ASSIGNMENTS = {"assignment_expression", "augmented_assignment_expression"}
_SCOPES = {
    "arrow_function", "function_expression", "function_declaration", "class_declaration",
    "method_definition", "generator_function", "generator_function_declaration", "class",
}


def _effects(statement: Node) -> tuple[set[bytes], set[bytes], bool, bool]:
    """Conservative inputs, writes, exits and unsupported flow for one whole statement."""
    inputs: set[bytes] = set()
    writes: set[bytes] = set()
    exits = opaque = False
    stack = [statement]
    while stack:
        item = stack.pop()
        kind = item.type
        if kind in _SCOPES:
            # Neither the return nor a write in a nested function is immediate.
            opaque = True
            continue
        if kind in {"type_arguments", "type_annotation", "type_query", "type_parameters"}:
            continue
        if kind in {"return_statement", "throw_statement"}:
            exits = True
        elif kind in _ASSIGNMENTS or kind in {"variable_declarator", "update_expression"}:
            field = {"variable_declarator": "name", "update_expression": "argument"}.get(
                kind, "left"
            )
            target = item.child_by_field_name(field)
            if target and target.type == "identifier":
                writes.add(target.text)
            else:
                opaque = True
        elif kind in {"identifier", "shorthand_property_identifier"}:
            # A bare callee is a separate call edge. Its arguments and the
            # receiver of a method call still contribute local values.
            parent = item.parent
            if (parent and parent.type == "call_expression"
                    and parent.child_by_field_name("function") == item):
                continue
            inputs.add(item.text)
        elif kind in {
            "for_statement", "for_in_statement", "while_statement", "do_statement",
            "try_statement", "switch_statement", "await_expression", "yield_expression",
            "call_expression", "new_expression", "ERROR",
        }:
            opaque = True
        stack.extend(item.named_children)
    return inputs, writes, exits, opaque


def _select(statement: Node, needed: set[bytes], bindings: set[bytes]) -> tuple[bool, bool]:
    """Keep declarations, but kill the old value after a definite plain assignment."""
    inputs, writes, exits, opaque = _effects(statement)
    declaration = statement.type in {"lexical_declaration", "variable_declaration"}
    if not (exits or needed & writes or (declaration and bindings & writes)):
        # Unknown side effects might mutate a captured value. Preserve the gap
        # even if no local read or write is visible in this statement.
        if not opaque or not inputs & needed:
            return False, opaque
        # A member write can depend on a key or a separate RHS binding.
        # It does not overwrite the entire receiver. Keep earlier mutations.
        needed.update(inputs)
        bindings.update(inputs)
        return True, True

    # Conditional writes may not execute. Keep the previous value, both arms
    # and the predicate. Only a standalone direct binding can kill a value.
    simple = statement.type == "expression_statement" or declaration
    children = [n for n in statement.named_children if n.type != "comment"] if simple else []
    if len(children) == 1 and len(writes) == 1:
        expr = children[0]
        if expr.type in {"variable_declarator", "assignment_expression"}:
            name = expr.child_by_field_name("name" if declaration else "left")
            value = expr.child_by_field_name("value" if declaration else "right")
            if name and name.type == "identifier":
                live = name.text in needed
                needed.discard(name.text)
                if declaration:
                    bindings.discard(name.text)
                if live and value:
                    used = _effects(value)[0]
                    needed.update(used)
                    bindings.update(used)
                return True, opaque
    needed.update(inputs)
    bindings.update(inputs)
    return True, opaque


def argument_context(node: Node, boundary: Node) -> dict[str, Any]:
    """Navigate to variable definitions and guards. Only source reads can verify them."""
    call = node.parent
    if not call or node.start_point.row - boundary.start_point.row < 5:
        return {}
    args = call.child_by_field_name("arguments")
    if not args:
        return {}
    gap = {"argument_context_incomplete": True}
    if args.named_child_count > 64 or args.descendant_count > MAX_NODES:
        return gap
    needed, writes, _, opaque = _effects(args)
    if not needed:
        return {}
    bindings = needed.copy()
    body = boundary.child_by_field_name("body")
    if not body or body.type != "statement_block":
        return gap
    statement = call
    for _ in range(16):
        if statement.parent == body:
            break
        if not statement.parent or statement.parent == boundary:
            return gap
        statement = statement.parent
    else:
        return gap
    spans = []
    partial = (
        opaque or bool(writes) or statement.start_point.row < node.start_point.row - 2
        or statement.type not in {
            "return_statement", "expression_statement", "lexical_declaration",
            "variable_declaration", "throw_statement",
        }
    )
    previous = statement.prev_named_sibling
    remaining, lines = MAX_NODES - args.descendant_count, 0
    for _ in range(64):
        if not previous:
            break
        item = previous
        previous = item.prev_named_sibling
        if item.type == "comment":
            continue
        remaining -= item.descendant_count
        if remaining < 0:
            partial = True
            break
        keep, uncertain = _select(item, needed, bindings)
        partial |= uncertain
        if not keep:
            continue
        size = item.end_point.row - item.start_point.row + 1
        if size > 8 or lines + size > MAX_LINES or len(spans) >= MAX_RANGES:
            partial = True
            continue
        lines += size
        spans.append({"start_line": item.start_point.row + 1, "end_line": item.end_point.row + 1})
    # An unresolved local can be captured from outside the callback. Do not
    # attribute a similarly named local in an outer scope to this invocation.
    params = boundary.child_by_field_name("parameters")
    if params and params.named_child_count <= 32:
        uses_parameter = False
        for param in params.named_children:
            pattern = param.child_by_field_name("pattern")
            if pattern and pattern.type == "identifier" and pattern.text in bindings:
                uses_parameter = True
                bindings.discard(pattern.text)
        # A distant pass-through may have no preceding statements at all.
        # Preserve its signature so the reader can bind the incoming value.
        if uses_parameter and not spans and node.start_point.row - params.start_point.row > 20:
            if params.end_point.row - params.start_point.row < 8:
                spans.append({"start_line": params.start_point.row + 1,
                              "end_line": params.end_point.row + 1})
            else:
                partial = True
    single = boundary.child_by_field_name("parameter")
    if single and single.type == "identifier":
        bindings.discard(single.text)
    context: dict[str, Any] = gap if previous or partial or bindings else {}
    if spans:
        context["argument_spans"] = spans[::-1]
    return context
