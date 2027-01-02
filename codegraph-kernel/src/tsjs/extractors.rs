//! The extract_* family — continuation of the Walker impl (see mod.rs for the
//! porting contract). Each function mirrors its namesake in
//! src/extraction/tree-sitter.ts; TS-file line references are as of the R2
//! port. Bug-for-bug fidelity is deliberate — fix the TS side first.

use crate::textutil as util;
use super::{
    body_of, is_builtin_type, is_data_member_name, is_host_global_root, is_literal_receiver, is_object_member_function,
    is_react_hoc, is_sfc_script_host, is_static_object_key, is_variable_type, is_vue_collection_name, Extra, Scope,
    object_key_name_of, push_base36, push_indexed_member_name, DataMemberHolder, ObjectMemberList, Walker,
    INIT_SIGNATURE_CHARS,
    OBJECT_DATA_MEMBER_MAX_DEPTH, OBJECT_DATA_MEMBER_VALUE_CHARS,
};
use super::Variant;
use crate::buffers::edge_kind_index;
use std::collections::HashSet;
use crate::tree::Node;

/// What `constructor_member` finds (#2966): the owner's row, kind and name,
/// the method's name, and whether it is static (`Ctor.m`, not `Ctor.prototype.m`).
pub(super) struct ConstructorMember {
    row: u32,
    kind: &'static str,
    owner: String,
    name: String,
    is_static: bool,
}

/// What stands before the method's name in a call on an expression that no
/// name says, placed at that name. Mirrors tree-sitter.ts's UNNAMED_RECEIVER.
const UNNAMED_RECEIVER: &str = "().";

impl<'t> Walker<'t> {
    // --- extractFunction --------------------------------------------------------

    pub(super) fn extract_function(&mut self, node: Node<'t>, name_override: Option<String>) {
        // `!nameOverride`: an empty override is as absent as none (`??`
        // below still keeps it, as the reference's does).
        let no_override = name_override.as_deref().is_none_or(str::is_empty);
        // `Ctor.prototype.m = function () {…}` / `Ctor.m = function () {…}`: a
        // method of the constructor (or class) the scope declares (#2966).
        if no_override && matches!(node.kind(), "function_expression" | "arrow_function" | "generator_function") {
            if let Some(assignment) = node.parent().filter(|p| p.kind() == "assignment_expression") {
                if let Some(member) = self.constructor_member(assignment, node) {
                    self.extract_constructor_member(node, assignment, member);
                    return;
                }
            }
        }

        let mut name = name_override
            .clone()
            .unwrap_or_else(|| self.extract_name(node));

        // Arrow/function-expression values: resolve the name from the parent
        // variable_declarator (`export const useAuth = () => {}`), or from a
        // CommonJS export assignment (`exports.getItems = async () => {}`,
        // #1675). Mirrors TreeSitterExtractor.extractFunction.
        let mut common_js_export = false;
        if no_override
            && name == "<anonymous>"
            && matches!(node.kind(), "arrow_function" | "function_expression" | "generator_function")
        {
            if let Some(parent) = node.parent() {
                if parent.kind() == "variable_declarator" {
                    if let Some(var_name) = parent.child_by_field_name("name") {
                        name = self.text(var_name).to_string();
                    }
                } else if parent.kind() == "assignment_expression" {
                    // `if (exportName)`: an empty property (a zero-width
                    // MISSING one) names nothing, and the function stays
                    // anonymous, its body walked.
                    if let Some(export_name) = self.common_js_export_name(parent, node).filter(|n| !n.is_empty()) {
                        name = export_name;
                        common_js_export = true;
                    }
                }
            }
        }
        if name == "<anonymous>" {
            // Still walk the body: module wrappers hold named inner functions
            // and calls that would otherwise be lost (#528).
            let body = body_of(node);
            self.visit_parameter_defaults(node, body);
            if let Some(body) = body {
                self.visit_function_body(body);
            }
            return;
        }

        let exported_member = self.exported_member_fn == Some(node.id());
        let extra = Extra {
            docstring: crate::docstring::preceding_docstring(node, self.src),
            signature: self.signature_of(node),
            visibility: self.visibility_of(node),
            is_exported: Some(common_js_export || exported_member || self.is_exported(node)),
            is_async: Some(self.is_async(node)),
            is_static: self.is_static(node),
            ..Extra::default()
        };
        let Some(row) = self.create_node("function", &name, node, extra) else {
            return;
        };

        self.extract_type_annotations(node, row);
        self.extract_decorators_for(node, row);

        self.stack.push(Scope { row, kind: "function", name });
        let body = body_of(node);
        self.visit_parameter_defaults(node, body);
        if let Some(body) = body {
            self.visit_function_body(body);
        }
        self.stack.pop();
    }

    /// A parameter's default value is code the function runs, each time a
    /// call leaves that argument out (#2588). Each default, and a computed key
    /// in a destructured parameter, is walked as the body is, with the same
    /// scope on the stack; the names a parameter binds and its type annotation
    /// are not. A function with no body never runs. Mirrors
    /// TreeSitterExtractor.visitParameterDefaults.
    fn visit_parameter_defaults(&mut self, func: Node<'t>, body: Option<Node<'t>>) {
        // TS_JS_CHAIN_LANGUAGES only: ArkTS walks no parameter default.
        if self.variant == Variant::Arkts {
            return;
        }
        let Some(body) = body else { return };
        // A class field holds its function: `onPick = (item = first()) => {…}`.
        let owner = if matches!(func.kind(), "public_field_definition" | "field_definition") {
            body.parent()
        } else {
            Some(func)
        };
        if let Some(params) = owner.and_then(|o| o.child_by_field_name("parameters")) {
            self.visit_pattern_defaults(params);
        }
    }

    /// The defaults in a parameter list or a destructuring pattern, in source
    /// order. Mirrors TreeSitterExtractor.visitPatternDefaults.
    fn visit_pattern_defaults(&mut self, node: Node<'t>) {
        stack_guard!();
        match node.kind() {
            "formal_parameters" | "object_pattern" | "array_pattern" | "rest_pattern" => {
                for child in node.named_children(&mut node.walk()) {
                    self.visit_pattern_defaults(child);
                }
            }
            "required_parameter" | "optional_parameter" => {
                if let Some(pattern) = node.child_by_field_name("pattern") {
                    self.visit_pattern_defaults(pattern);
                }
                if let Some(value) = node.child_by_field_name("value") {
                    self.visit_function_body(value);
                }
            }
            "assignment_pattern" | "object_assignment_pattern" => {
                if let Some(left) = node.child_by_field_name("left") {
                    self.visit_pattern_defaults(left);
                }
                if let Some(right) = node.child_by_field_name("right") {
                    self.visit_function_body(right);
                }
            }
            "pair_pattern" => {
                if let Some(key) = node.child_by_field_name("key").filter(|k| k.kind() == "computed_property_name") {
                    self.visit_function_body(key);
                }
                if let Some(value) = node.child_by_field_name("value") {
                    self.visit_pattern_defaults(value);
                }
            }
            _ => {}
        }
    }

    /// The property a CommonJS export assignment binds a function to —
    /// `exports.NAME = <node>` / `module.exports.NAME = <node>`, or the same
    /// with the name in quotes, `exports["NAME"] = <node>` — or None for any
    /// other assignment. The node must be the assignment's whole right-hand
    /// side. Mirrors TreeSitterExtractor.commonJsExportName.
    fn common_js_export_name(&self, assignment: Node<'t>, value: Node<'t>) -> Option<String> {
        // JS-family only (commonJsExportName): never ArkTS.
        if self.variant == Variant::Arkts {
            return None;
        }
        let right = assignment.child_by_field_name("right")?;
        if right.start_byte() != value.start_byte() || right.end_byte() != value.end_byte() {
            return None;
        }
        let left = assignment.child_by_field_name("left")?;
        if !matches!(left.kind(), "member_expression" | "subscript_expression") {
            return None;
        }
        let object = left.child_by_field_name("object")?;
        if !matches!(self.text(object), "exports" | "module.exports") {
            return None;
        }
        if left.kind() == "subscript_expression" {
            return self.quoted_identifier(left.child_by_field_name("index")?).map(str::to_string);
        }
        let property = left.child_by_field_name("property")?;
        if property.kind() != "property_identifier" {
            return None;
        }
        Some(self.text(property).to_string())
    }

    /// The constructor (or class) a function assigned to `Ctor.prototype.m` or
    /// `Ctor.m` is a method of, when `Ctor` is a function or class declared in
    /// the scope the assignment is written in (#2966). None for anything else:
    /// another target, a constructor declared elsewhere or later, a generated
    /// or minified bundle. The function must be the assignment's whole
    /// right-hand side. Mirrors TreeSitterExtractor.constructorMember.
    pub(super) fn constructor_member(&self, assignment: Node<'t>, value: Node<'t>) -> Option<ConstructorMember> {
        if !self.owns_object_literals() {
            return None;
        }
        let right = assignment.child_by_field_name("right")?;
        if right.start_byte() != value.start_byte() || right.end_byte() != value.end_byte() {
            return None;
        }
        let left = assignment.child_by_field_name("left")?;
        if left.kind() != "member_expression" {
            return None;
        }
        let property = left.child_by_field_name("property")?;
        if property.kind() != "property_identifier" {
            return None;
        }
        let name = self.text(property);
        if name == "prototype" {
            return None;
        }
        let mut object = left.child_by_field_name("object")?;
        let mut is_static = true;
        if object.kind() == "member_expression" {
            let link = object.child_by_field_name("property")?;
            if link.kind() != "property_identifier" || self.text(link) != "prototype" {
                return None;
            }
            object = object.child_by_field_name("object")?;
            is_static = false;
        }
        if object.kind() != "identifier" {
            return None;
        }
        let owner = self.text(object).to_string();
        let &(row, kind) = self.scope_declarations.get(&(self.top_row(), owner.clone()))?;
        Some(ConstructorMember { row, kind, owner, name: name.to_string(), is_static })
    }

    /// Extract a function assigned to `Ctor.prototype.m` / `Ctor.m` as method
    /// `m` of `Ctor`: contained by it and qualified under it (`Ctor::m`), as a
    /// class's method is, static for `Ctor.m`. Its body is walked under the
    /// method. Mirrors TreeSitterExtractor.extractConstructorMember.
    fn extract_constructor_member(&mut self, node: Node<'t>, assignment: Node<'t>, member: ConstructorMember) {
        let statement = assignment.parent().filter(|p| p.kind() == "expression_statement").unwrap_or(assignment);
        let extra = Extra {
            docstring: crate::docstring::preceding_docstring(statement, self.src),
            signature: self.signature_of(node),
            visibility: self.visibility_of(node),
            is_async: Some(self.is_async(node)),
            is_static: Some(member.is_static),
            ..Extra::default()
        };
        self.stack.push(Scope { row: member.row, kind: member.kind, name: member.owner });
        if let Some(row) = self.create_node("method", &member.name, node, extra) {
            self.extract_type_annotations(node, row);
            self.extract_decorators_for(node, row);
            self.stack.push(Scope { row, kind: "method", name: member.name });
            let body = body_of(node);
            self.visit_parameter_defaults(node, body);
            if let Some(body) = body {
                self.visit_function_body(body);
            }
            self.stack.pop();
        }
        self.stack.pop();
    }

    /// The name a string literal spells when it is a plain identifier: `'svc'`
    /// or `"getItems"` → the text between the quotes. None for anything else,
    /// including a string with an escape or a character no identifier can
    /// hold. Mirrors quotedIdentifier in tree-sitter.ts.
    fn quoted_identifier(&self, node: Node<'t>) -> Option<&'t str> {
        if node.kind() != "string" {
            return None;
        }
        let text = self.text(node);
        let quoted = text.len() >= 2
            && (text.starts_with('\'') || text.starts_with('"'))
            && text.ends_with(&text[..1]);
        if !quoted {
            return None;
        }
        let key = &text[1..text.len() - 1];
        let mut chars = key.chars();
        let first = chars.next()?;
        if !(first.is_ascii_alphabetic() || first == '_' || first == '$')
            || !chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
        {
            return None;
        }
        Some(key)
    }

    // --- reactComponentHoc / extractReactComponentNode (#841) --------------------

    /// Some(inner) when the initializer is a recognized component wrapper —
    /// inner is the inline render function, or None for `styled.x`/`memo(Ref)`.
    /// Outer None = not a component wrapper.
    fn react_component_hoc(&self, value: Node<'t>) -> Option<Option<Node<'t>>> {
        if self.is_typed_styled_template(value) {
            return Some(None);
        }
        if value.kind() != "call_expression" {
            return None;
        }
        let callee = value.child_by_field_name("function")?;
        let callee_text = self.text(callee);
        if super::is_styled_callee(callee_text) {
            return Some(None);
        }
        if !is_react_hoc(callee_text) {
            return None;
        }
        let mut inner: Option<Node> = None;
        if let Some(args) = value.child_by_field_name("arguments") {
            for a in args.named_children(&mut args.walk()) {
                if matches!(a.kind(), "arrow_function" | "function_expression") {
                    inner = Some(a);
                    break;
                }
            }
        }
        Some(inner)
    }

    /// A typed styled tag, `styled.div<Props>` before a template literal, which
    /// parses as comparisons: `(styled.div < Props) > template`. The leftmost
    /// operand is the `styled` tag against a `<`; the rightmost is the
    /// template_string against a `>` (`>>` when the type argument ends in its
    /// own `<…>`). Mirrors TreeSitterExtractor.isTypedStyledTemplate.
    fn is_typed_styled_template(&self, value: Node<'t>) -> bool {
        if value.kind() != "binary_expression" {
            return false;
        }
        let (mut tag_parent, mut tag) = (value, value.child_by_field_name("left"));
        while let Some(t) = tag.filter(|t| t.kind() == "binary_expression") {
            (tag_parent, tag) = (t, t.child_by_field_name("left"));
        }
        let (mut template_parent, mut template) = (value, value.child_by_field_name("right"));
        while let Some(t) = template.filter(|t| t.kind() == "binary_expression") {
            (template_parent, template) = (t, t.child_by_field_name("right"));
        }
        let (Some(tag), Some(template)) = (tag, template) else {
            return false;
        };
        let operator = |n: Node<'t>| n.child_by_field_name("operator").map(|o| o.kind()).unwrap_or("");
        let closing = operator(template_parent);
        template.kind() == "template_string"
            && operator(tag_parent) == "<"
            && !closing.is_empty()
            && closing.bytes().all(|b| b == b'>')
            && super::is_styled_callee(self.text(tag))
    }

    fn extract_react_component_node(
        &mut self,
        name: &str,
        declarator: Node<'t>,
        inner_fn: Option<Node<'t>>,
        extra: Extra,
    ) {
        let Some(row) = self.create_node("component", name, declarator, extra) else {
            return;
        };
        self.stack.push(Scope { row, kind: "component", name: name.to_string() });
        match inner_fn {
            Some(inner) => {
                let body = body_of(inner);
                self.visit_parameter_defaults(inner, body);
                if let Some(body) = body {
                    self.visit_function_body(body);
                }
            }
            // Without a render function, the initializer is walked instead.
            None => {
                if let Some(value) = declarator.child_by_field_name("value") {
                    self.walk_component_wrapper(value);
                }
            }
        }
        self.stack.pop();
    }

    /// A wrapper with no render function of its own (`styled.div\`…\``,
    /// `styled(Base).attrs(…)<P>\`…\``, `styled(Base)(styles)`, `memo(Base)`),
    /// walked with its component on the stack as a constant's initializer is
    /// (#693): the template's interpolations and the `.attrs()` / options /
    /// style-function / comparator arguments are the component's code. The
    /// wrapper's own chain (`styled`, `styled.div`, `.attrs`, `memo`) is not
    /// recorded, the component it wraps is left to the JSX synthesizer (it is
    /// what this one renders), and a typed tag's type operands are not walked.
    /// Mirrors TreeSitterExtractor.walkComponentWrapper.
    fn walk_component_wrapper(&mut self, link: Node<'t>) {
        stack_guard!();
        match link.kind() {
            "binary_expression" => {
                // `(styled(Base) < Props) > \`…\``: the tag is the leftmost
                // operand and the template the rightmost; between is the type.
                let mut tag = Some(link);
                while let Some(t) = tag.filter(|t| t.kind() == "binary_expression") {
                    tag = t.child_by_field_name("left");
                }
                let mut template = Some(link);
                while let Some(t) = template.filter(|t| t.kind() == "binary_expression") {
                    template = t.child_by_field_name("right");
                }
                if let Some(tag) = tag {
                    self.walk_component_wrapper(tag);
                }
                if let Some(template) = template {
                    self.visit_function_body(template);
                }
            }
            "call_expression" => {
                let callee = link.child_by_field_name("function");
                if let Some(c) = callee {
                    self.walk_component_wrapper(c);
                }
                let Some(args) = link.child_by_field_name("arguments") else { return };
                // A tagged template's argument is its template: the styles.
                if args.kind() != "arguments" {
                    self.visit_function_body(args);
                    return;
                }
                // `styled(Base)`, `memo(Base)`: the first argument is the
                // component wrapped, or a wrapper around it.
                let callee_text = callee.map(|c| self.text(c)).unwrap_or("");
                let root = callee_text == "styled" || is_react_hoc(callee_text);
                let base = args
                    .named_child(0)
                    .filter(|f| root && matches!(f.kind(), "identifier" | "member_expression"));
                for (i, arg) in args.named_children(&mut args.walk()).enumerate() {
                    if base.map(|b| b.start_byte() == arg.start_byte()).unwrap_or(false) {
                        continue;
                    }
                    if root && i == 0 && arg.kind() == "call_expression" && self.is_component_wrapper_call(arg) {
                        self.walk_component_wrapper(arg);
                    } else if matches!(arg.kind(), "arrow_function" | "function_expression") {
                        // A style or `.attrs()` function runs as the component's
                        // code: its body is walked, the function never named.
                        let body = body_of(arg);
                        self.visit_parameter_defaults(arg, body);
                        if let Some(body) = body {
                            self.visit_function_body(body);
                        }
                    } else {
                        self.visit_function_body(arg);
                    }
                }
                self.capture_wrapper_argument_refs(args, base);
            }
            "member_expression" | "subscript_expression" => {
                if let Some(object) = link.child_by_field_name("object") {
                    self.walk_component_wrapper(object);
                }
            }
            "non_null_expression" | "parenthesized_expression" | "instantiation_expression" => {
                // `styled.div<{ open: boolean }>` error-recovers into a call on
                // `non_null_expression(instantiation_expression(styled.div, …))`.
                if let Some(inner) = link.child_by_field_name("function").or_else(|| link.named_child(0)) {
                    self.walk_component_wrapper(inner);
                }
            }
            _ => {}
        }
    }

    /// A call reactComponentHoc reads as a component wrapper: `styled…(…)`,
    /// `memo(…)`, `forwardRef(…)`. Mirrors isComponentWrapperCall.
    fn is_component_wrapper_call(&self, call: Node<'t>) -> bool {
        let Some(callee) = call.child_by_field_name("function") else { return false };
        let text = self.text(callee);
        super::is_styled_callee(text) || is_react_hoc(text)
    }

    /// Function-as-value candidates (#756) among a wrapper call's arguments,
    /// attributed to the component — never the component the call wraps.
    /// Mirrors captureWrapperArgumentRefs.
    fn capture_wrapper_argument_refs(&mut self, args: Node<'t>, base: Option<Node<'t>>) {
        // FN_REF_SPECS has no ArkTS entry: nothing is captured.
        if self.variant == Variant::Arkts {
            return;
        }
        let Some(mode) = super::fnref::dispatch(args.kind()) else { return };
        if self.stack.is_empty() {
            return;
        }
        let from = self.top_row();
        for (cand, _mode) in super::fnref::capture(args, mode, self.src) {
            if base.map(|b| b.start_byte() == cand.column_byte).unwrap_or(false) {
                continue;
            }
            self.fn_ref_cands.push((from, cand));
        }
    }

    // --- extractClass ------------------------------------------------------------

    pub(super) fn extract_class(&mut self, node: Node<'t>) {
        let resolved_body = body_of(node); // skipBodilessClass unset for TS/JS
        let name = self.extract_name(node);
        // A class expression's name is bound inside the expression alone:
        // never exported by it, and its head is its signature, which a
        // declaration lacks (#2499). Mirrors TreeSitterExtractor.extractClass.
        let expression = node.kind() == "class";
        let extra = Extra {
            docstring: crate::docstring::preceding_docstring(node, self.src),
            visibility: self.visibility_of(node),
            is_exported: Some(!expression && self.is_exported(node)),
            signature: if expression { resolved_body.map(|body| class_expression_head(self.src, node, body)) } else { None },
            ..Extra::default()
        };
        let Some(row) = self.create_node("class", &name, node, extra) else {
            return;
        };

        self.extract_inheritance(node, row);
        self.extract_decorators_for(node, row);

        self.stack.push(Scope { row, kind: "class", name });
        let body = resolved_body.unwrap_or(node);
        for c in body.named_children(&mut body.walk()) {
            self.visit_node(c);
        }
        self.stack.pop();
    }

    // --- extractMethod -------------------------------------------------------------

    pub(super) fn extract_method(&mut self, node: Node<'t>) {
        if !self.inside_class_like() {
            // Object-literal methods are ephemeral: walk the body only.
            if let Some(parent) = node.parent() {
                if matches!(parent.kind(), "object" | "object_expression") {
                    let body = body_of(node);
                    self.visit_parameter_defaults(node, body);
                    if let Some(body) = body {
                        self.visit_function_body(body);
                    }
                    return;
                }
            }
            self.extract_function(node, None);
            return;
        }

        let name = self.extract_name(node);
        let extra = Extra {
            docstring: crate::docstring::preceding_docstring(node, self.src),
            signature: self.signature_of(node),
            visibility: self.visibility_of(node),
            is_async: Some(self.is_async(node)),
            is_static: self.is_static(node),
            ..Extra::default() // methods carry no isExported (mirrors extractMethod)
        };
        let Some(row) = self.create_node("method", &name, node, extra) else {
            return;
        };

        self.extract_type_annotations(node, row);
        self.extract_decorators_for(node, row);

        self.stack.push(Scope { row, kind: "method", name });
        let body = body_of(node);
        self.visit_parameter_defaults(node, body);
        if let Some(body) = body {
            self.visit_function_body(body);
        }
        self.stack.pop();
    }

    // --- extractInterface / extractEnum / members -----------------------------------

    pub(super) fn extract_interface(&mut self, node: Node<'t>) {
        let name = self.extract_name(node);
        let extra = Extra {
            docstring: crate::docstring::preceding_docstring(node, self.src),
            is_exported: Some(self.is_exported(node)),
            ..Extra::default()
        };
        let Some(row) = self.create_node("interface", &name, node, extra) else {
            return;
        };
        self.extract_inheritance(node, row);
        self.stack.push(Scope { row, kind: "interface", name });
        let body = body_of(node).unwrap_or(node);
        for c in body.named_children(&mut body.walk()) {
            self.visit_node(c);
        }
        self.stack.pop();
    }

    pub(super) fn extract_enum(&mut self, node: Node<'t>) {
        let Some(body) = body_of(node) else { return };
        let name = self.extract_name(node);
        let extra = Extra {
            docstring: crate::docstring::preceding_docstring(node, self.src),
            visibility: self.visibility_of(node),
            is_exported: Some(self.is_exported(node)),
            ..Extra::default()
        };
        let Some(row) = self.create_node("enum", &name, node, extra) else {
            return;
        };
        self.extract_inheritance(node, row);
        self.stack.push(Scope { row, kind: "enum", name });
        for child in body.named_children(&mut body.walk()) {
            if matches!(child.kind(), "property_identifier" | "enum_assignment") {
                self.extract_enum_members(child);
            } else {
                self.visit_node(child);
            }
        }
        self.stack.pop();
    }

    fn extract_enum_members(&mut self, node: Node<'t>) {
        if let Some(name_node) = node.child_by_field_name("name") {
            let name = self.text(name_node).to_string();
            self.create_node("enum_member", &name, node, Extra::default());
            return;
        }
        let mut found = false;
        for child in node.named_children(&mut node.walk()) {
            if matches!(child.kind(), "simple_identifier" | "identifier" | "property_identifier") {
                let name = self.text(child).to_string();
                self.create_node("enum_member", &name, child, Extra::default());
                found = true;
            }
        }
        if !found && node.named_child_count() == 0 {
            let name = self.text(node).to_string();
            self.create_node("enum_member", &name, node, Extra::default());
        }
    }

    // --- extractProperty (#808 property-classified class fields) ---------------------

    pub(super) fn extract_property(&mut self, node: Node<'t>) -> Option<(u32, String)> {
        let docstring = crate::docstring::preceding_docstring(node, self.src);
        let visibility = self.visibility_of(node);
        let is_static = Some(self.is_static(node).unwrap_or(false)); // `?? false` — always present

        let name_node = node
            .child_by_field_name("name")
            .or_else(|| node.child_by_field_name("property"))
            .or_else(|| {
                (0..node.named_child_count())
                    .filter_map(|i| node.named_child(i))
                    .find(|c| c.kind() == "identifier")
            })?;
        let name = self.text(name_node).to_string();

        // TS/JS field definitions carry an explicit `type` field; the generic
        // scan is for other languages (#808). A `property_signature` (an
        // interface member, #1638) carries a `type` field and no value, so it
        // reads the type field too: the generic scan's exclusion list covers
        // `identifier` but not the `property_identifier` an interface member is
        // named with, so it would stop on the name and make the signature repeat
        // it (`counts counts`) instead of naming the type. Mirrors
        // extractProperty's isTsJsField.
        let is_ts_js_field = matches!(
            node.kind(),
            "public_field_definition" | "field_definition" | "property_signature"
        );
        let type_node = if is_ts_js_field {
            node.child_by_field_name("type")
        } else {
            (0..node.named_child_count()).filter_map(|i| node.named_child(i)).find(|c| {
                !matches!(
                    c.kind(),
                    "modifier"
                        | "modifiers"
                        | "identifier"
                        | "accessor_list"
                        | "accessors"
                        | "equals_value_clause"
                )
            })
        };
        // `.replace(/^:\s*/, '')`, then `typeText ? … : name`: a type that is
        // empty once its colon is gone (`x: ;`, a zero-width MISSING type) is
        // no type, and the signature is the name alone.
        let type_text = type_node.map(|t| super::strip_type_colon(self.text(t))).filter(|t| !t.is_empty());
        let signature = match type_text {
            Some(t) => format!("{t} {name}"),
            None => name.clone(),
        };

        let row = self.create_node(
            "property",
            &name,
            node,
            Extra { docstring, signature: Some(signature), visibility, is_static, ..Extra::default() },
        )?;
        self.extract_decorators_for(node, row);
        self.extract_type_annotations(node, row);
        // A class property that holds an object literal (`static defaults =
        // {…}`) has its members as a declaration's are (#3408). Its signature
        // is its type and shows nothing of the literal.
        if matches!(node.kind(), "public_field_definition" | "field_definition") {
            self.extract_object_data_members(node.child_by_field_name("value"), row, "property", &name, 0);
        }
        Some((row, name))
    }

    // --- extractVariable (TS/JS branch) ------------------------------------------------

    /// A top-level binding exported by a LATER statement rather than at its
    /// declaration: `export default NAME`, `export { NAME }`, `export { NAME as
    /// default }`. The declaration's own `is_exported` (an `export_statement`
    /// ancestor) cannot see these. Mirrors TreeSitterExtractor.isExportedLater.
    pub(super) fn is_exported_later(&self, name: &str) -> bool {
        if name.is_empty()
            || !name.chars().next().map(|c| c.is_ascii_alphabetic() || c == '_' || c == '$').unwrap_or(false)
            || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
        {
            return false;
        }
        self.later_exports().contains(name)
    }

    /// Every name a statement of the file exports after it was declared: the
    /// one `export default NAME` names, and each word between the braces of an
    /// `export { … }`. Read once for the file. Asking the source again for each
    /// name, with a pattern compiled for it, cost a file of twenty thousand
    /// unexported constants a second for every megabyte, and four times that
    /// for each doubling.
    fn later_exports(&self) -> &HashSet<&'t str> {
        self.later_exports.get_or_init(|| {
            // The reference finds each line that opens with `export` and a
            // space (`/^[ \t]*export(?=\s)/gm`) and tries one statement there
            // (`/[ \t]*export\s+(?:default\s+([A-Za-z_$][0-9A-Za-z_$]*)\s*;?[ \t]*$
            // |\{([^}]*)\})/my`). Read by hand, with JavaScript's rules: a line
            // starts after `\n`, `\r`, U+2028 or U+2029 (`^` and `$` under `m`),
            // `\s` is JavaScript's whitespace (U+FEFF yes, U+0085 no) and the
            // names are ASCII. The `regex` crate has no `$` for U+2028.
            let src: &'t str = self.src;
            let bytes = src.as_bytes();
            let mut names: HashSet<&'t str> = HashSet::new();
            let mut line = 0usize;
            loop {
                let mut word = line;
                while word < bytes.len() && (bytes[word] == b' ' || bytes[word] == b'\t') {
                    word += 1;
                }
                if bytes[word..].starts_with(b"export") {
                    later_export_statement(src, word + "export".len(), &mut names);
                }
                // The next line starts after the next line terminator.
                let mut next = word;
                loop {
                    if next >= bytes.len() {
                        return names;
                    }
                    let terminator = js_line_terminator_len(bytes, next);
                    if terminator > 0 {
                        line = next + terminator;
                        break;
                    }
                    next += 1;
                }
            }
        })
    }

    /// Returns the initializers it walked under the symbol they declare — a
    /// constant's or a variable's (#693), a component wrapper's — whose fn-ref
    /// candidates that walk already took for the symbol (the caller's scan of
    /// the declaration skips them; it would take each again for the file).
    /// Mirrors TreeSitterExtractor.extractVariable.
    pub(super) fn extract_variable(&mut self, node: Node<'t>) -> Option<HashSet<usize>> {
        let mut walked: Option<HashSet<usize>> = None;
        let is_const = self.is_const_decl(node);
        let kind: &'static str = if is_const { "constant" } else { "variable" };
        let docstring = crate::docstring::preceding_docstring(node, self.src);
        let is_exported = self.is_exported(node); // `?? false` — always present

        for child in node.named_children(&mut node.walk()) {
            if child.kind() != "variable_declarator" {
                continue;
            }
            let Some(name_node) = child.child_by_field_name("name") else { continue };
            let value = child.child_by_field_name("value");

            // Destructured patterns mint no node — except RTK Query generated
            // hooks (`export const { useGetXQuery } = api`).
            if matches!(name_node.kind(), "object_pattern" | "array_pattern") {
                if name_node.kind() == "object_pattern"
                    && value.map(|v| v.kind() == "identifier").unwrap_or(false)
                {
                    self.extract_rtk_hook_bindings(name_node, is_exported);
                }
                // The initializer (and any default in the pattern) still runs:
                // walk the declarator as a function body walks it, with the
                // enclosing scope on the stack (#2340). Mirrors
                // TreeSitterExtractor.extractVariable.
                self.visit_function_body(child);
                continue;
            }
            let name = self.text(name_node).to_string();

            // Arrow/function/generator values extract as functions, named by the declarator.
            if let Some(v) = value {
                if matches!(v.kind(), "arrow_function" | "function_expression" | "generator_function") {
                    self.extract_function(v, None);
                    continue;
                }
            }

            let init_signature = value.and_then(|v| util::init_signature(self.text(v)));

            // React HOC-wrapped components (#841), PascalCase-gated.
            if let Some(v) = value {
                if util::pascal_case().is_match(&name) {
                    if let Some(inner) = self.react_component_hoc(v) {
                        self.extract_react_component_node(
                            &name,
                            child,
                            inner,
                            Extra {
                                docstring: docstring.clone(),
                                signature: init_signature.clone(),
                                is_exported: Some(is_exported),
                                ..Extra::default()
                            },
                        );
                        if inner.is_none() {
                            walked.get_or_insert_with(HashSet::new).insert(v.id());
                        }
                        continue;
                    }
                }
            }

            let var_row = self.create_node(
                kind,
                &name,
                child,
                Extra {
                    docstring: docstring.clone(),
                    signature: init_signature.clone(),
                    is_exported: Some(is_exported),
                    ..Extra::default()
                },
            );
            if let Some(row) = var_row {
                self.extract_variable_type_annotation(child, row);
                // The literal's documented data members, as nodes of their own (#3408).
                self.extract_object_data_members(value, row, kind, &name, INIT_SIGNATURE_CHARS);
            }

            // A named object literal owns its function members, exported or
            // not (#2300): `const api = { load() {…} }` gives `api::load`. The
            // rest of the literal is walked under the owner (#693). Mirrors
            // the ownedObject branch of TreeSitterExtractor.extractVariable.
            if let (Some(row), Some(obj)) = (var_row, self.owned_object_value(value)) {
                self.extract_owned_object_members(obj, row, kind, &name, true, false, false);
                walked.get_or_insert_with(HashSet::new).insert(obj.id());
                continue;
            }

            // Exported const object-of-functions / store shapes.
            let object_of_fns: Option<Node> = match value {
                Some(v) if matches!(v.kind(), "object" | "object_expression") => Some(v),
                Some(v) if v.kind() == "call_expression" => self.find_initializer_returned_object(v, 0),
                _ => None,
            };
            let has_inline_fns = object_of_fns
                .map(|o| self.object_has_inline_functions(o))
                .unwrap_or(false);
            // "Exported" includes the two-statement form `const useStore =
            // create(…)` … `export default useStore` (is_exported_later), the
            // shape most React Native stores are written in. Mirrors
            // TreeSitterExtractor.isExportedLater.
            let extract_object_methods =
                (is_exported || self.is_exported_later(&name)) && object_of_fns.is_some() && has_inline_fns;

            let rtk_endpoints = match value {
                Some(v) if v.kind() == "call_expression" => self.find_rtk_endpoints_object(v),
                _ => None,
            };
            let pinia_setup = match value {
                Some(v) if v.kind() == "call_expression" => self.find_pinia_setup_fn(v),
                _ => None,
            };
            let mut store_collections: Vec<Node> = Vec::new();
            if let Some(v) = value {
                if matches!(v.kind(), "call_expression" | "new_expression") {
                    store_collections.extend(self.find_vue_store_collection_objects(v));
                }
            }
            if let Some(obj) = object_of_fns {
                if !extract_object_methods
                    && is_vue_collection_name(&name)
                    && self.looks_like_vue_store_file()
                {
                    store_collections.push(obj);
                }
            }

            // Walk the initializer for calls, ATTRIBUTED to the declared symbol
            // (#693) — except the object/store shapes whose members are
            // extracted method-by-method below (walking those too would
            // double-count each member arrow's calls). Before this the walk ran
            // with only the FILE on the stack (`const cfg = load()` recorded the
            // file as load's caller) and object literals were skipped outright.
            let members_extracted_separately = extract_object_methods
                || rtk_endpoints.is_some()
                || pinia_setup.is_some()
                || !store_collections.is_empty();
            if let Some(v) = value {
                if !members_extracted_separately {
                    match var_row {
                        Some(row) => {
                            self.stack.push(Scope { row, kind, name: name.clone() });
                            self.visit_function_body(v);
                            self.stack.pop();
                            walked.get_or_insert_with(HashSet::new).insert(v.id());
                        }
                        None => self.visit_function_body(v),
                    }
                }
            }

            if extract_object_methods {
                if let Some(obj) = object_of_fns {
                    self.extract_object_literal_functions(obj);
                }
            }
            if let Some(rtk) = rtk_endpoints {
                self.extract_rtk_endpoints(rtk);
            }
            if let Some(setup) = pinia_setup {
                self.extract_pinia_setup_body(setup);
            }
            for coll in store_collections {
                self.extract_object_literal_functions(coll);
            }
        }
        walked
    }

    /// extractRtkHookBindings — `export const { useGetXQuery } = api`.
    fn extract_rtk_hook_bindings(&mut self, pattern: Node<'t>, is_exported: bool) {
        for binding in pattern.named_children(&mut pattern.walk()) {
            if binding.kind() != "shorthand_property_identifier_pattern" {
                continue;
            }
            let name = self.text(binding).to_string();
            if !util::rtk_hook_name().is_match(&name) {
                continue;
            }
            self.create_node(
                "function",
                &name,
                binding,
                Extra {
                    is_exported: Some(is_exported),
                    signature: Some("= RTK Query generated hook".to_string()),
                    ..Extra::default()
                },
            );
        }
    }

    // --- a named object literal's data members (#3408) ----------------------------------

    /// objectLiteralOf: the object literal `value` is, through `as const`,
    /// `satisfies T` and parentheses.
    fn object_literal_of(&self, value: Option<Node<'t>>) -> Option<Node<'t>> {
        let mut node = value?;
        while matches!(node.kind(), "as_expression" | "satisfies_expression" | "parenthesized_expression") {
            let mut cursor = node.walk();
            let inner = node.named_children(&mut cursor).find(|child| child.kind() != "comment");
            node = inner?;
        }
        matches!(node.kind(), "object" | "object_expression").then_some(node)
    }

    /// commentMarks: every byte offset in the source where a comment could
    /// begin, each `//` and `/*`, in order; read once for the file. A stretch of
    /// source with none holds no comment, so a literal of plain values is told
    /// from one somebody documented without visiting a member. More than the
    /// comments (`'a//b'` in a string is one), never fewer. The `//` of
    /// `https://` is left out: no comment that documents a member follows a `:`
    /// directly, and a table of URLs is the commonest literal with a `//`.
    fn comment_marks(&self) -> &[u32] {
        self.comment_marks.get_or_init(|| {
            let src = self.src;
            let bytes = src.as_bytes();
            let mut marks = Vec::new();
            let mut from = 0usize;
            // `/`, `*` and `:` are single bytes that no longer character holds,
            // so every `from` is a character boundary.
            while let Some(found) = src[from..].find('/') {
                let at = from + found;
                match bytes.get(at + 1) {
                    Some(b'*') => {
                        marks.push(at as u32);
                        from = at + 2;
                    }
                    Some(b'/') => {
                        if at == 0 || bytes[at - 1] != b':' {
                            marks.push(at as u32);
                        }
                        from = at + 2;
                    }
                    _ => from = at + 1,
                }
            }
            marks
        })
    }

    /// mayHoldComment: whether a comment could begin in `[start, end)`.
    fn may_hold_comment(&self, start: usize, end: usize) -> bool {
        let marks = self.comment_marks();
        let at = marks.partition_point(|&mark| (mark as usize) < start);
        at < marks.len() && (marks[at] as usize) < end
    }

    /// extractObjectDataMembers: the data members of the literal a module-scope
    /// owner is initialized with. A documented member becomes a `field` node,
    /// with the comment above it as its docstring. Only those: a node for
    /// every member of a long literal multiplied the index of a project of
    /// plain settings by seventeen (tree-sitter.ts,
    /// OBJECT_DATA_MEMBER_MAX_DEPTH). All of them are listed on the owner by
    /// name (`objectMembers`, in the row's extraJson), which is what a search
    /// by name reads. Keys that read as names, no array rows. Nodes and names
    /// only; the calls written in a member's value are extracted where they
    /// always were. A literal the owner's signature shows whole lists nothing
    /// and one no comment is written in gets no nodes: with neither, its
    /// members are never visited.
    ///
    /// `shown` is how much of the value the owner's signature shows, in UTF-16
    /// units: a hundred for a declaration, none for the file. The owner is the
    /// declaration the value initializes, or the file (row 0) for a value no
    /// declaration holds (extract_module_value_members), which keeps one list
    /// for all of them.
    fn extract_object_data_members(&mut self, value: Option<Node<'t>>, row: u32, kind: &'static str, name: &str, shown: usize) {
        let Some(value) = value else { return };
        if !self.owns_object_literals() {
            return;
        }
        let literals = self.member_literals_of(value);
        if literals.is_empty() {
            return;
        }
        let listed = self.longer_than_units(value, shown);
        let of_file = kind == "file";
        let mut list = if !listed {
            None
        } else if of_file {
            Some(self.file_member_list.take().unwrap_or_default())
        } else {
            Some(ObjectMemberList::default())
        };
        let rest = (!of_file).then(|| self.enter_owner(row, kind, name, false));
        for literal in literals {
            if list.is_none() && !self.may_hold_comment(literal.start_byte(), literal.end_byte()) {
                continue;
            }
            let mut holders: Vec<DataMemberHolder<'t>> = Vec::new();
            self.walk_object_data_members(literal, 1, &mut holders, &mut list);
        }
        if let Some(rest) = rest {
            self.leave_owner(rest);
        }
        if of_file {
            if list.is_some() {
                self.file_member_list = list;
            }
        } else if let Some(list) = list.filter(|list| !list.names.is_empty()) {
            self.set_object_members(row, &list);
        }
    }

    /// Write a list onto its owner's row, as the `objectMembers` of its extraJson.
    pub(super) fn set_object_members(&mut self, row: u32, list: &ObjectMemberList) {
        // Both strings are of letters, digits and ` . _ $ { } # + -`: nothing JSON escapes.
        let extra = format!(r#"{{"objectMembers":{{"names":"{}","lines":"{}"}}}}"#, list.names, list.lines);
        let extra_ref = self.arena.put(&extra);
        self.tables.set_node_extra_json(row, extra_ref);
    }

    /// memberLiteralsOf: the object literals whose members a value gives its
    /// owner. The value itself, through `as const`, `satisfies` and
    /// parentheses, or the literals handed directly to the call or the `new`
    /// it is (`defineConfig({…})`, `new Vuex.Store({…})`).
    fn member_literals_of(&self, value: Node<'t>) -> Vec<Node<'t>> {
        let mut node = value;
        while matches!(node.kind(), "as_expression" | "satisfies_expression" | "parenthesized_expression") {
            let mut cursor = node.walk();
            let inner = node.named_children(&mut cursor).find(|child| child.kind() != "comment");
            let Some(inner) = inner else { return Vec::new() };
            node = inner;
        }
        if matches!(node.kind(), "object" | "object_expression") {
            return vec![node];
        }
        if !matches!(node.kind(), "call_expression" | "new_expression") {
            return Vec::new();
        }
        let Some(arguments) = node.child_by_field_name("arguments") else { return Vec::new() };
        let mut cursor = arguments.walk();
        arguments.named_children(&mut cursor).filter_map(|argument| self.object_literal_of(Some(argument))).collect()
    }

    /// extractModuleValueMembers: the members of what a module exports or
    /// assigns with no declaration to hold them (`export default {…}`,
    /// `export default defineConfig({…})`, `module.exports = {…}`). They are
    /// listed on the file, and a documented one is a `field` node at file
    /// scope. Not in a single-file component, whose default export is the
    /// component.
    fn extract_module_value_members(&mut self, value: Option<Node<'t>>) {
        if value.is_none() || is_sfc_script_host(self.file_path) {
            return;
        }
        self.extract_object_data_members(value, 0, "file", "", 0);
    }

    /// assignsToNames: an assignment's target that is a name or a path of
    /// names (`config`, `module.exports`, `window.App.config`), not `this.x`
    /// or `a[k]`.
    fn assigns_to_names(&self, left: Option<Node<'t>>) -> bool {
        let Some(left) = left else { return false };
        if !matches!(left.kind(), "identifier" | "member_expression") {
            return false;
        }
        let text = self.text(left);
        !text.starts_with("this.")
            && text.split('.').all(|link| {
                let mut bytes = link.bytes();
                matches!(bytes.next(), Some(b) if b.is_ascii_alphabetic() || b == b'_' || b == b'$')
                    && bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'$')
            })
    }

    /// Whether `node`'s text is longer than `units` UTF-16 units, which is how
    /// tree-sitter.ts measures it. The bytes settle it without a count unless
    /// they are between one and three times as many.
    fn longer_than_units(&self, node: Node<'t>, units: usize) -> bool {
        let bytes = node.end_byte() - node.start_byte();
        if bytes <= units {
            return false;
        }
        bytes > units * 3 || util::utf16_len(self.text(node)) > units
    }

    /// `holders` are the members between the owner and `obj` that have no node
    /// yet, outermost first: each holds the literal the next is written in. The
    /// first documented member found under them gives them their nodes, in that
    /// order, and puts them on the stack; a branch with nothing documented in
    /// it leaves no node behind.
    ///
    /// `list` takes the name of every member, in source order, with `{` and
    /// `}` around the members of a nested literal and `#` before one that has
    /// a node; None when the owner lists none.
    fn walk_object_data_members(
        &mut self,
        obj: Node<'t>,
        depth: usize,
        holders: &mut Vec<DataMemberHolder<'t>>,
        list: &mut Option<ObjectMemberList>,
    ) {
        // A listed literal has every member visited, a hundred thousand of
        // them in a table of data: each is asked for its kind once, for its key
        // and value by the fields' ids, and nothing of it is copied.
        let (key_field, value_field) = *self.pair_fields.get_or_init(|| {
            let language = obj.language();
            let id = |name: &str| language.field_id_for_name(name).map_or(0, std::num::NonZeroU16::get);
            (id("key"), id("value"))
        });
        let mut cursor = obj.walk();
        // Whether the named child before this one is a comment: what
        // prev_named_sibling would say, kept from the pass itself.
        let mut under_comment = false;
        for member in obj.named_children(&mut cursor) {
            let commented = under_comment;
            let member_kind = member.kind();
            under_comment = member_kind == "comment";
            if member_kind != "pair" {
                continue;
            }
            // Neither a comment above it nor room for one inside it: a plain
            // value, or a literal of them. Nothing here can have a node, so
            // where nothing is listed either it is left.
            let plain = !commented && !self.may_hold_comment(member.start_byte(), member.end_byte());
            if plain {
                let Some(listed) = list.as_mut() else { continue };
                // Most members of a listed literal are a name and a number or
                // a string, read from the SOURCE without another question of
                // the parser (plainLeafMemberName). On a tree with an error
                // the text and the tree can disagree (an unterminated string
                // whose pair's `value` is the next member's object): the
                // reference goes by the text, and so does this.
                if let Some(name) = self.plain_leaf_member_name(member.start_byte(), member.end_byte()) {
                    Self::list_object_member(listed, name, member);
                    continue;
                }
            }
            let Some(key) = member.child_by_field_id(key_field) else { continue };
            if !matches!(key.kind(), "property_identifier" | "string") {
                continue;
            }
            let value = member.child_by_field_id(value_field);
            let value_kind = value.map_or("", |v| v.kind());
            // A function member is the owner's `function` node already (owned_member_function).
            if is_object_member_function(value_kind) {
                continue;
            }
            let name = object_key_name_of(self.text(key));
            if !is_data_member_name(name) {
                continue;
            }
            let nested = if depth < OBJECT_DATA_MEMBER_MAX_DEPTH && matches!(value_kind, "object" | "object_expression" | "as_expression" | "satisfies_expression" | "parenthesized_expression") {
                self.object_literal_of(value)
            } else {
                None
            };
            // The comment above the member, never the one trailing the member before it.
            let docstring = if commented {
                crate::docstring::preceding_docstring_skipping_trailing(member, self.src)
            } else {
                None
            };
            let mut held: Option<u32> = None;
            if docstring.as_deref().is_some_and(|d| !d.is_empty()) {
                for holder in holders.iter_mut() {
                    if holder.made {
                        continue;
                    }
                    let made = self.create_node(
                        "field",
                        &holder.name,
                        holder.member,
                        Extra { not_value_target: true, ..Extra::default() },
                    );
                    if let Some(holder_row) = made {
                        self.stack.push(Scope { row: holder_row, kind: "field", name: holder.name.clone() });
                    }
                    holder.made = made.is_some();
                }
                let signature = match (nested, value) {
                    (None, Some(v)) => {
                        // Only the start of the value is read: a member can hold a megabyte of rows.
                        let text = self.text(v);
                        let (shown, truncated) = util::slice_utf16(text, OBJECT_DATA_MEMBER_VALUE_CHARS);
                        if text.is_empty() {
                            None
                        } else if truncated {
                            Some(format!("= {shown}..."))
                        } else {
                            Some(format!("= {shown}"))
                        }
                    }
                    _ => None,
                };
                held = self.create_node(
                    "field",
                    name,
                    member,
                    Extra { docstring, signature, not_value_target: true, ..Extra::default() },
                );
            }
            // Listed before what it holds, and marked below if it has a node
            // or is given one by a documented member found under it. `before`
            // is where the list stood, `named` where it stands with the name alone.
            let before = list.as_ref().map(|l| l.names.len());
            if let Some(list) = list.as_mut() {
                Self::list_object_member(list, name, member);
            }
            let named = list.as_ref().map_or(0, |l| l.names.len());
            let mut has_node = held.is_some();
            if let Some(nested) = nested {
                if list.is_some() || self.may_hold_comment(nested.start_byte(), nested.end_byte()) {
                    if let Some(list) = list.as_mut() {
                        list.push_token("{");
                    }
                    let inner = list.as_ref().map_or(0, |l| l.names.len());
                    if let Some(field_row) = held {
                        self.stack.push(Scope { row: field_row, kind: "field", name: name.to_string() });
                        let mut under: Vec<DataMemberHolder<'t>> = Vec::new();
                        self.walk_object_data_members(nested, depth + 1, &mut under, list);
                        self.stack.pop();
                    } else {
                        holders.push(DataMemberHolder { member, name: name.to_string(), made: false });
                        self.walk_object_data_members(nested, depth + 1, holders, list);
                        if holders.pop().is_some_and(|holder| holder.made) {
                            self.stack.pop();
                            has_node = true;
                        }
                    }
                    if let Some(list) = list.as_mut() {
                        if list.names.len() == inner {
                            list.names.truncate(named);
                        } else {
                            list.push_token("}");
                        }
                    }
                }
            }
            if let (Some(list), Some(names_len)) = (list.as_mut(), before) {
                if has_node {
                    // The name starts after the space that follows what was there.
                    list.names.insert(if names_len == 0 { 0 } else { names_len + 1 }, '#');
                }
            }
        }
    }

    /// plainLeafMemberName (tree-sitter.ts): the name of the member written in
    /// `[start, end)` of the source when its TEXT alone says it is a data
    /// member that holds no literal: a key that reads as a name (or a quoted
    /// one), a colon, and a value that begins with a digit, a quote, a
    /// backtick, `[`, a sign, or the whole word `true`, `false` or `null`.
    /// None for every other member, which the tree is asked about.
    ///
    /// The reference counts in UTF-16 units and this in bytes of the same
    /// text: every test is of an ASCII character at a position reached by
    /// stepping over ASCII characters from `start` (a name's, a space's, a
    /// colon's), or compares a position with `end` in the same unit, or (a
    /// quoted key's) takes the text between two quotes, which the name test
    /// then refuses outside ASCII; a character outside ASCII stops every scan
    /// in both (its UTF-16 unit and its lead byte are both 128 or more, and
    /// neither is a name, space, quote or digit), so each test answers the same.
    fn plain_leaf_member_name(&self, start: usize, end: usize) -> Option<&'t str> {
        let src: &'t str = self.src;
        let bytes = src.as_bytes();
        let at_byte = |i: usize| bytes.get(i).copied();
        let is_name = |b: u8| b.is_ascii_alphanumeric() || b == b'_' || b == b'$';
        let mut at = start;
        let first = at_byte(at)?;
        let name: &'t str = if first == b'\'' || first == b'"' {
            // `source.indexOf(quote, at + 1)`, then `close >= end`.
            let close = at + 1 + src[at + 1..].find(first as char)?;
            if close >= end {
                return None;
            }
            let name = &src[at + 1..close];
            at = close + 1;
            name
        } else {
            // The name runs as far as name characters do, past `end` too, as
            // the reference's loop does (it has no bound but the text's end).
            let mut to = at;
            while at_byte(to).is_some_and(is_name) {
                to += 1;
            }
            if to == at {
                return None;
            }
            let name = &src[at..to];
            at = to;
            name
        };
        if !is_data_member_name(name) {
            return None;
        }
        let plain_space = |b: u8| matches!(b, b' ' | b'\t' | b'\n' | b'\r');
        while at < end && at_byte(at).is_some_and(plain_space) {
            at += 1;
        }
        // `source.charCodeAt(at) !== 58`, with no test of `end`.
        if at_byte(at) != Some(b':') {
            return None;
        }
        at += 1;
        while at < end && at_byte(at).is_some_and(plain_space) {
            at += 1;
        }
        if at >= end {
            return None;
        }
        let c = at_byte(at)?;
        if c.is_ascii_digit() || matches!(c, b'\'' | b'"' | b'`' | b'[' | b'-' | b'+') {
            return Some(name);
        }
        for word in ["true", "false", "null"] {
            if bytes[at..].starts_with(word.as_bytes()) {
                // The whole word: a name character, a backslash or anything
                // outside ASCII after it continues a name.
                let after = at_byte(at + word.len());
                let continues = after.is_some_and(|b| is_name(b) || b == b'\\' || b >= 128);
                if at + word.len() >= end || !continues {
                    return Some(name);
                }
            }
        }
        None
    }

    /// listObjectMember: add `member` to its owner's list, its name as the
    /// index reads it and where it is.
    fn list_object_member(list: &mut ObjectMemberList, name: &str, member: Node<'t>) {
        if !list.names.is_empty() {
            list.names.push(' ');
        }
        push_indexed_member_name(&mut list.names, name);
        let line = member.start_position().row as u32 + 1;
        let more = (member.end_position().row - member.start_position().row) as u32;
        if !list.lines.is_empty() {
            list.lines.push(' ');
        }
        // A file's list takes each value where the walk comes to it, which is
        // not always further down: the step back is written with its sign.
        if line < list.line {
            list.lines.push('-');
        }
        push_base36(&mut list.lines, line.abs_diff(list.line));
        if more > 0 {
            list.lines.push('+');
            push_base36(&mut list.lines, more);
        }
        list.line = line;
    }

    // --- owned object literals (#2300) ------------------------------------------------

    /// ownsObjectLiterals: a generated or minified bundle — named so or not —
    /// keeps the old shape. (Every tsjs variant is TS/JS, so only that check
    /// remains; it is computed once per file.)
    fn owns_object_literals(&self) -> bool {
        self.owns_objects
    }

    /// ownedMemberFunction: the function an owned literal's member becomes,
    /// named by its static key — `load() {…}`, `load: () => {…}`,
    /// `load: function () {…}`, `load: function* () {…}`. None for every other
    /// member (a computed key, a value, a shorthand, a spread).
    fn owned_member_function(&self, member: Node<'t>) -> Option<(Node<'t>, String)> {
        if member.kind() == "method_definition" {
            let key = member.child_by_field_name("name")?;
            if !is_static_object_key(key.kind()) {
                return None;
            }
            return Some((member, util::object_key_name(self.text(key))));
        }
        if member.kind() != "pair" {
            return None;
        }
        let key = member.child_by_field_name("key")?;
        let value = member.child_by_field_name("value")?;
        if !is_static_object_key(key.kind()) || !is_object_member_function(value.kind()) {
            return None;
        }
        Some((value, util::object_key_name(self.text(key))))
    }

    /// ownedObjectValue: `value` when it is an object literal owning at least
    /// one function member.
    pub(super) fn owned_object_value(&self, value: Option<Node<'t>>) -> Option<Node<'t>> {
        let value = value?;
        if !matches!(value.kind(), "object" | "object_expression") || !self.owns_object_literals() {
            return None;
        }
        for member in value.named_children(&mut value.walk()) {
            if self.owned_member_function(member).is_some() {
                return Some(value);
            }
        }
        None
    }

    /// Put an owner on the stack — on top of the file alone for one on the
    /// global object — returning what was set aside for leave_owner.
    fn enter_owner(&mut self, row: u32, kind: &'static str, name: &str, global: bool) -> Vec<Scope> {
        let rest = if global { self.stack.split_off(1) } else { Vec::new() };
        self.stack.push(Scope { row, kind, name: name.to_string() });
        rest
    }

    fn leave_owner(&mut self, rest: Vec<Scope>) {
        self.stack.pop();
        self.stack.extend(rest);
    }

    /// extractOwnedObjectMembers: each function member becomes its own node,
    /// qualified under the owner (at file scope for one on the global object).
    /// Every other member runs where the literal is written: under the owner
    /// for a module-scope declaration (`values_under_owner`, #693), under the
    /// enclosing scope for a local or an assignment. The literal's shorthand
    /// members go to the function-as-value capture the same way.
    fn extract_owned_object_members(&mut self, obj: Node<'t>, row: u32, kind: &'static str, name: &str, values_under_owner: bool, global: bool, exported: bool) {
        let held = values_under_owner.then(|| self.enter_owner(row, kind, name, global));
        self.maybe_capture_fn_refs(obj);
        for member in obj.named_children(&mut obj.walk()) {
            if let Some((func, member_name)) = self.owned_member_function(member) {
                // The members of the module's export object are exported (#2966).
                self.exported_member_fn = exported.then(|| func.id());
                if values_under_owner {
                    self.extract_function(func, Some(member_name));
                } else {
                    let rest = self.enter_owner(row, kind, name, global);
                    self.extract_function(func, Some(member_name));
                    self.leave_owner(rest);
                }
                self.exported_member_fn = None;
            } else {
                self.visit_function_body(member);
            }
        }
        if let Some(rest) = held {
            self.leave_owner(rest);
        }
    }

    /// extractLocalObjectOwner: `const api = { load() {…} }` in a function body
    /// or an IIFE gets the node a module-scope declaration would, with its
    /// members under it. False when the declarator holds no owned literal.
    pub(super) fn extract_local_object_owner(&mut self, declarator: Node<'t>) -> bool {
        let Some(name_node) = declarator.child_by_field_name("name") else { return false };
        if name_node.kind() != "identifier" {
            return false;
        }
        let Some(obj) = self.owned_object_value(declarator.child_by_field_name("value")) else {
            return false;
        };
        let is_const = declarator.parent().map(|d| self.is_const_decl(d)).unwrap_or(false);
        let kind: &'static str = if is_const { "constant" } else { "variable" };
        let name = self.text(name_node).to_string();
        // A local: never the target of another scope's value read.
        let extra = Extra {
            docstring: crate::docstring::preceding_docstring(declarator, self.src),
            signature: util::init_signature(self.text(obj)),
            is_exported: Some(false),
            not_value_target: true,
            ..Extra::default()
        };
        let Some(row) = self.create_node(kind, &name, declarator, extra) else { return false };
        self.extract_variable_type_annotation(declarator, row);
        self.extract_object_data_members(Some(obj), row, kind, &name, INIT_SIGNATURE_CHARS);
        self.extract_owned_object_members(obj, row, kind, &name, false, false, false);
        true
    }

    /// extractAssignedObjectOwner: `window.App = {…}` / `App.utils = {…}` /
    /// `dw_page = {…}`. A plain identifier target is qualified like a
    /// declaration. A path's owner is named by its last link and qualified by
    /// the path as written, and so are its members (`window.App::init`); a
    /// path on the global object is global wherever it is written, so it is
    /// contained by the file. False (nothing extracted) for any other assignment.
    pub(super) fn extract_assigned_object_owner(&mut self, node: Node<'t>, module_level: bool) -> bool {
        let right = node.child_by_field_name("right");
        let obj = self.owned_object_value(right);
        let path = if obj.is_some() { self.object_owner_path(node.child_by_field_name("left")) } else { None };
        // A plain name assigned at module level is a global (`dw_page = {…}`);
        // in a function it is a local being reassigned.
        let (Some(obj), Some(path)) = (obj, path.filter(|path| path.len() > 1 || module_level)) else {
            // An object that owns no function gets no node here. Assigned to a
            // name at module level it is a module's settings all the same
            // (`module.exports = {…}`): its members are the file's (#3408).
            if module_level && self.assigns_to_names(node.child_by_field_name("left")) {
                self.extract_module_value_members(right);
            }
            return false;
        };
        let qualified_name = (path.len() > 1).then(|| path.join("."));
        let global = path.len() > 1 && is_host_global_root(&path[0]);
        let rest = if global { self.stack.split_off(1) } else { Vec::new() };
        let statement = node.parent().filter(|p| p.kind() == "expression_statement").unwrap_or(node);
        let name = path.last().cloned().unwrap_or_default();
        // `App.utils` is read as `App.utils`, never as a bare `utils`.
        let extra = Extra {
            docstring: crate::docstring::preceding_docstring(statement, self.src),
            signature: util::init_signature(self.text(obj)),
            is_exported: Some(false),
            qualified_name: qualified_name.clone(),
            not_value_target: !(path.len() == 1 || global),
            ..Extra::default()
        };
        let row = self.create_node("variable", &name, node, extra);
        self.stack.extend(rest);
        let Some(row) = row else { return false };
        let exported = qualified_name.as_deref() == Some("module.exports");
        if let Some(qualified_name) = qualified_name {
            self.object_path_owners.insert(row, qualified_name);
        }
        self.extract_object_data_members(Some(obj), row, "variable", &name, INIT_SIGNATURE_CHARS);
        self.extract_owned_object_members(obj, row, "variable", &name, false, global, exported);
        true
    }

    /// objectOwnerPath: an assignment target's links written as plain names
    /// (`dw_page` → [dw_page], `App.utils.dom` → [App, utils, dom],
    /// `module.exports`, the module's export object, #2966), or None for
    /// anything else — `this.x`, `a[k]`, a call, another CommonJS export
    /// target (`exports.x`, `module.exports.x`), or a prototype.
    fn object_owner_path(&self, left: Option<Node<'t>>) -> Option<Vec<String>> {
        let mut path: Vec<String> = Vec::new();
        let mut cur = left?;
        while cur.kind() == "member_expression" {
            let property = cur.child_by_field_name("property")?;
            if property.kind() != "property_identifier" {
                return None;
            }
            path.push(self.text(property).to_string());
            cur = cur.child_by_field_name("object")?;
        }
        if cur.kind() != "identifier" {
            return None;
        }
        let root = self.text(cur);
        // `path` holds the links last to first here.
        let export_object = root == "module" && path.len() == 1 && path[0] == "exports";
        if !export_object && (root == "module" || root == "exports" || path.iter().any(|p| p == "prototype")) {
            return None;
        }
        path.push(root.to_string());
        path.reverse();
        Some(path)
    }

    // --- object-literal / store helpers -------------------------------------------------

    pub(super) fn extract_object_literal_functions(&mut self, obj: Node<'t>) {
        for member in obj.named_children(&mut obj.walk()) {
            if member.kind() == "pair" {
                let key = member.child_by_field_name("key");
                let value = member.child_by_field_name("value");
                if let (Some(k), Some(v)) = (key, value) {
                    if matches!(v.kind(), "arrow_function" | "function_expression") {
                        let name = util::object_key_name(self.text(k));
                        self.extract_function(v, Some(name));
                    } else if v.kind() == "call_expression" {
                        // `key: Effect.fn("…")(function* () {…})` — see
                        // curried_wrapper_bound_name.
                        let fun = v
                            .child_by_field_name("arguments")
                            .and_then(|a| a.named_child(0));
                        if let Some(f) = fun {
                            if let Some(bound) = self.curried_wrapper_bound_name(f) {
                                self.extract_function(f, Some(bound));
                            }
                        }
                    }
                }
            } else if member.kind() == "method_definition" {
                if let Some(k) = member.child_by_field_name("name") {
                    let name = util::object_key_name(self.text(k));
                    self.extract_function(member, Some(name));
                }
            }
        }
    }

    fn find_initializer_returned_object(&self, call: Node<'t>, depth: u32) -> Option<Node<'t>> {
        stack_guard!();
        if depth > 4 {
            return None;
        }
        let args = call.child_by_field_name("arguments")?;
        for arg in args.named_children(&mut args.walk()) {
            if matches!(arg.kind(), "arrow_function" | "function_expression") {
                if let Some(obj) = self.function_returned_object(arg) {
                    return Some(obj);
                }
            } else if arg.kind() == "call_expression" {
                if let Some(obj) = self.find_initializer_returned_object(arg, depth + 1) {
                    return Some(obj);
                }
            }
        }
        None
    }

    fn function_returned_object(&self, fn_node: Node<'t>) -> Option<Node<'t>> {
        fn as_object<'t>(n: Node<'t>) -> Option<Node<'t>> {
            stack_guard!();
            match n.kind() {
                "object" | "object_expression" => Some(n),
                "parenthesized_expression" => {
                    for i in 0..n.named_child_count() {
                        if let Some(inner) = n.named_child(i).and_then(as_object) {
                            return Some(inner);
                        }
                    }
                    None
                }
                _ => None,
            }
        }
        let body = fn_node.child_by_field_name("body")?;
        if let Some(direct) = as_object(body) {
            return Some(direct);
        }
        if body.kind() == "statement_block" {
            for stmt in body.named_children(&mut body.walk()) {
                if stmt.kind() != "return_statement" {
                    continue;
                }
                for j in 0..stmt.named_child_count() {
                    if let Some(obj) = stmt.named_child(j).and_then(as_object) {
                        return Some(obj);
                    }
                }
            }
        }
        None
    }

    pub(super) fn object_has_inline_functions(&self, obj: Node) -> bool {
        for member in obj.named_children(&mut obj.walk()) {
            if member.kind() == "method_definition" {
                return true;
            }
            if member.kind() == "pair" {
                if let Some(v) = member.child_by_field_name("value") {
                    if matches!(v.kind(), "arrow_function" | "function_expression") {
                        return true;
                    }
                }
            }
        }
        false
    }

    fn find_rtk_endpoints_object(&self, call: Node<'t>) -> Option<Node<'t>> {
        let callee = call.child_by_field_name("function")?;
        let callee_name = match callee.kind() {
            "identifier" => self.text(callee),
            "member_expression" => {
                let prop = callee.child_by_field_name("property").unwrap_or(callee);
                self.text(prop)
            }
            _ => "",
        };
        if callee_name != "createApi" && callee_name != "injectEndpoints" {
            return None;
        }
        let args = call.child_by_field_name("arguments")?;
        for arg in args.named_children(&mut args.walk()) {
            if !matches!(arg.kind(), "object" | "object_expression") {
                continue;
            }
            for member in arg.named_children(&mut arg.walk()) {
                if member.kind() == "pair" {
                    let Some(key) = member.child_by_field_name("key") else { continue };
                    if self.text(key) != "endpoints" {
                        continue;
                    }
                    if let Some(value) = member.child_by_field_name("value") {
                        if matches!(value.kind(), "arrow_function" | "function_expression") {
                            return self.function_returned_object(value);
                        }
                    }
                } else if member.kind() == "method_definition" {
                    let Some(key) = member.child_by_field_name("name") else { continue };
                    if self.text(key) != "endpoints" {
                        continue;
                    }
                    return self.function_returned_object(member);
                }
            }
        }
        None
    }

    fn extract_rtk_endpoints(&mut self, obj: Node<'t>) {
        for member in obj.named_children(&mut obj.walk()) {
            if member.kind() != "pair" {
                continue;
            }
            let key = member.child_by_field_name("key");
            let value = member.child_by_field_name("value");
            let (Some(key), Some(value)) = (key, value) else { continue };
            if value.kind() != "call_expression" {
                continue;
            }
            let Some(callee) = value.child_by_field_name("function") else { continue };
            if callee.kind() != "member_expression" {
                continue;
            }
            let method = self.text(callee.child_by_field_name("property").unwrap_or(callee));
            if method != "query" && method != "mutation" && method != "infiniteQuery" {
                continue;
            }
            let key_name = util::object_key_name(self.text(key));
            if let Some(handler) = self.rtk_endpoint_handler(value) {
                self.extract_function(handler, Some(key_name));
            } else {
                // Config-only endpoint: bare node spanning the builder call.
                let (sig, _) = util::slice_utf16(self.text(value), 80);
                let row = self.create_node(
                    "function",
                    &key_name,
                    value,
                    Extra { signature: Some(sig), ..Extra::default() },
                );
                if let Some(row) = row {
                    self.stack.push(Scope { row, kind: "function", name: key_name });
                    self.visit_function_body(value);
                    self.stack.pop();
                }
            }
        }
    }

    fn rtk_endpoint_handler(&self, call: Node<'t>) -> Option<Node<'t>> {
        let args = call.child_by_field_name("arguments")?;
        for arg in args.named_children(&mut args.walk()) {
            if !matches!(arg.kind(), "object" | "object_expression") {
                continue;
            }
            let mut query_fn: Option<Node> = None;
            let mut query: Option<Node> = None;
            let mut first_fn: Option<Node> = None;
            for member in arg.named_children(&mut arg.walk()) {
                let mut fn_node: Option<Node> = None;
                let mut key_name = "";
                if member.kind() == "pair" {
                    if let Some(v) = member.child_by_field_name("value") {
                        if matches!(v.kind(), "arrow_function" | "function_expression") {
                            fn_node = Some(v);
                            if let Some(k) = member.child_by_field_name("key") {
                                key_name = self.text(k);
                            }
                        }
                    }
                } else if member.kind() == "method_definition" {
                    fn_node = Some(member);
                    if let Some(k) = member.child_by_field_name("name") {
                        key_name = self.text(k);
                    }
                }
                let Some(f) = fn_node else { continue };
                if key_name == "queryFn" {
                    query_fn = Some(f);
                } else if key_name == "query" {
                    query = Some(f);
                }
                if first_fn.is_none() {
                    first_fn = Some(f);
                }
            }
            if let Some(f) = query_fn.or(query).or(first_fn) {
                return Some(f);
            }
        }
        None
    }

    pub(super) fn looks_like_vue_store_file(&mut self) -> bool {
        if let Some(v) = self.vue_store_file {
            return v;
        }
        let mut seen: std::collections::HashSet<&str> = std::collections::HashSet::new();
        for m in super::vue_store_signal().find_iter(self.src) {
            seen.insert(m.as_str());
            if seen.len() >= 2 {
                break;
            }
        }
        let v = seen.len() >= 2;
        self.vue_store_file = Some(v);
        v
    }

    fn find_vue_store_collection_objects(&self, call: Node<'t>) -> Vec<Node<'t>> {
        let callee = call
            .child_by_field_name("function")
            .or_else(|| call.child_by_field_name("constructor"));
        let Some(callee) = callee else { return vec![] };
        let callee_name = match callee.kind() {
            "identifier" => self.text(callee),
            "member_expression" => self.text(callee.child_by_field_name("property").unwrap_or(callee)),
            _ => "",
        };
        if !matches!(callee_name, "defineStore" | "createStore" | "Store") {
            return vec![];
        }
        let Some(args) = call.child_by_field_name("arguments") else { return vec![] };
        let mut objects = Vec::new();
        for arg in args.named_children(&mut args.walk()) {
            if !matches!(arg.kind(), "object" | "object_expression") {
                continue;
            }
            for member in arg.named_children(&mut arg.walk()) {
                if member.kind() != "pair" {
                    continue;
                }
                let Some(key) = member.child_by_field_name("key") else { continue };
                if !is_vue_collection_name(self.text(key)) {
                    continue;
                }
                if let Some(value) = member.child_by_field_name("value") {
                    if matches!(value.kind(), "object" | "object_expression") {
                        objects.push(value);
                    }
                }
            }
        }
        objects
    }

    /// extractStoreCollectionMethods: whether the object has an
    /// actions/mutations/getters collection, whose methods are extracted.
    fn extract_store_collection_methods(&mut self, config: Node<'t>) -> bool {
        let mut found = false;
        for member in config.named_children(&mut config.walk()) {
            if member.kind() != "pair" {
                continue;
            }
            let Some(key) = member.child_by_field_name("key") else { continue };
            if !is_vue_collection_name(self.text(key)) {
                continue;
            }
            if let Some(value) = member.child_by_field_name("value") {
                if matches!(value.kind(), "object" | "object_expression") {
                    self.extract_object_literal_functions(value);
                    found = true;
                }
            }
        }
        found
    }

    /// extractDefaultExportObject: `export default { … }`, read one of two
    /// ways; true when the statement's subtree is handled here. A Vuex module
    /// in a store file has its collections' methods extracted, and a store
    /// file's default object with neither a collection nor a function member is
    /// skipped, as before. Any other object with function members owns them
    /// (#3393) under a constant named for the export, `default` (members
    /// `default::fetchUser`), exported, its other members walked under it.
    pub(super) fn extract_default_export_object(&mut self, statement: Node<'t>) -> bool {
        // TS/JS only (dispatchNode): ArkTS walks `export default {…}` as children.
        if self.variant == Variant::Arkts {
            return false;
        }
        let Some(value) = statement.child_by_field_name("value") else { return false };
        if !matches!(value.kind(), "object" | "object_expression") {
            // `export default defineConfig({…})`, `export default {…} satisfies Config`:
            // no node of its own, and its members are the file's (#3408).
            self.extract_module_value_members(Some(value));
            return false;
        }
        if self.looks_like_vue_store_file() && self.extract_store_collection_methods(value) {
            return true;
        }
        let obj = if is_sfc_script_host(self.file_path) { None } else { self.owned_object_value(Some(value)) };
        let Some(obj) = obj else {
            // An object of values, as a file of settings or of messages exports.
            self.extract_module_value_members(Some(value));
            return self.looks_like_vue_store_file();
        };
        let extra = Extra {
            docstring: crate::docstring::preceding_docstring(statement, self.src),
            signature: util::init_signature(self.text(obj)),
            is_exported: Some(true),
            ..Extra::default()
        };
        let Some(row) = self.create_node("constant", "default", statement, extra) else {
            return self.looks_like_vue_store_file();
        };
        self.extract_object_data_members(Some(obj), row, "constant", "default", INIT_SIGNATURE_CHARS);
        self.extract_owned_object_members(obj, row, "constant", "default", true, false, false);
        true
    }

    fn find_pinia_setup_fn(&self, call: Node<'t>) -> Option<Node<'t>> {
        let callee = call.child_by_field_name("function")?;
        if callee.kind() != "identifier" || self.text(callee) != "defineStore" {
            return None;
        }
        let args = call.child_by_field_name("arguments")?;
        for arg in args.named_children(&mut args.walk()) {
            if !matches!(arg.kind(), "arrow_function" | "function_expression") {
                continue;
            }
            if let Some(body) = arg.child_by_field_name("body") {
                if body.kind() == "statement_block" {
                    return Some(arg);
                }
            }
        }
        None
    }

    fn extract_pinia_setup_body(&mut self, setup: Node<'t>) {
        let Some(body) = setup.child_by_field_name("body") else { return };
        if body.kind() != "statement_block" {
            return;
        }
        for stmt in body.named_children(&mut body.walk()) {
            if stmt.kind() == "function_declaration" {
                self.extract_function(stmt, None);
            } else if is_variable_type(stmt.kind()) {
                for decl in stmt.named_children(&mut stmt.walk()) {
                    if decl.kind() != "variable_declarator" {
                        continue;
                    }
                    if let Some(v) = decl.child_by_field_name("value") {
                        if matches!(v.kind(), "arrow_function" | "function_expression") {
                            self.extract_function(v, None);
                        }
                    }
                }
            }
        }
    }

    // --- extractTypeAlias + members (#359, #634) -------------------------------------

    /// Returns skipChildren (always false on the TS path — the alias value is
    /// still traversed by the dispatcher).
    pub(super) fn extract_type_alias(&mut self, node: Node<'t>) -> bool {
        let name = self.extract_name(node);
        if name == "<anonymous>" {
            return false;
        }
        let extra = Extra {
            docstring: crate::docstring::preceding_docstring(node, self.src),
            is_exported: Some(self.is_exported(node)),
            ..Extra::default()
        };
        let Some(row) = self.create_node("type_alias", &name, node, extra) else {
            return false;
        };
        if let Some(value) = node.child_by_field_name("value") {
            self.extract_type_refs_from_subtree(value, row);
            self.extract_ts_type_alias_members(value, row, &name);
            self.extract_ts_tuple_contract_names(value, row, &name);
        }
        false
    }

    fn extract_ts_type_alias_members(&mut self, value: Node<'t>, alias_row: u32, alias_name: &str) {
        let mut object_types: Vec<Node> = Vec::new();
        if value.kind() == "object_type" {
            object_types.push(value);
        } else if value.kind() == "intersection_type" {
            for op in value.named_children(&mut value.walk()) {
                if op.kind() == "object_type" {
                    object_types.push(op);
                }
            }
        } else {
            return;
        }

        self.stack.push(Scope { row: alias_row, kind: "type_alias", name: alias_name.to_string() });
        for obj_type in object_types {
            for child in obj_type.named_children(&mut obj_type.walk()) {
                if !matches!(child.kind(), "property_signature" | "method_signature") {
                    continue;
                }
                let Some(name_node) = child.child_by_field_name("name") else { continue };
                let member_name = self.text(name_node).to_string();
                if member_name.is_empty() {
                    continue;
                }
                let member_kind: &'static str = if child.kind() == "method_signature"
                    || self.is_ts_function_typed_property(child)
                {
                    "method"
                } else {
                    "property"
                };
                let extra = Extra {
                    docstring: crate::docstring::preceding_docstring(child, self.src),
                    signature: Some(self.text(child).to_string()),
                    qualified_name: Some(format!("{alias_name}::{member_name}")),
                    ..Extra::default()
                };
                self.create_node(member_kind, &member_name, child, extra);
                self.extract_type_annotations(child, alias_row);
            }
        }
        self.stack.pop();
    }

    fn extract_ts_tuple_contract_names(&mut self, value: Node<'t>, alias_row: u32, alias_name: &str) {
        let mut tuples: Vec<Node> = Vec::new();
        fn collect<'t>(n: Node<'t>, depth: u32, out: &mut Vec<Node<'t>>) {
            stack_guard!();
            if depth > 6 {
                return;
            }
            if n.kind() == "tuple_type" {
                out.push(n);
            }
            for c in n.named_children(&mut n.walk()) {
                collect(c, depth + 1, out);
            }
        }
        collect(value, 0, &mut tuples);
        if tuples.is_empty() {
            return;
        }

        self.stack.push(Scope { row: alias_row, kind: "type_alias", name: alias_name.to_string() });
        for tuple in tuples {
            for entry in tuple.named_children(&mut tuple.walk()) {
                if entry.kind() != "generic_type" {
                    continue;
                }
                let Some(type_args) = entry.child_by_field_name("type_arguments") else { continue };
                for arg in type_args.named_children(&mut type_args.walk()) {
                    if arg.kind() != "literal_type" {
                        continue;
                    }
                    let Some(str_node) = arg.named_child(0) else { continue };
                    if str_node.kind() != "string" {
                        continue;
                    }
                    let name = util::object_key_name(util::js_trim(self.text(str_node)));
                    if !util::ident_dollar().is_match(&name) {
                        continue;
                    }
                    let collapsed = collapse_ws(self.text(entry));
                    let (signature, _) = util::slice_utf16(util::js_trim(&collapsed), 120);
                    let extra = Extra {
                        signature: Some(signature),
                        qualified_name: Some(format!("{alias_name}::{name}")),
                        ..Extra::default()
                    };
                    self.create_node("method", &name, entry, extra);
                }
            }
        }
        self.stack.pop();
    }

    fn is_ts_function_typed_property(&self, property_signature: Node) -> bool {
        let Some(type_anno) = property_signature.child_by_field_name("type") else {
            return false;
        };
        for inner in type_anno.named_children(&mut type_anno.walk()) {
            if inner.kind() == "function_type" {
                return true;
            }
        }
        false
    }

    // --- extractImport + binding refs ---------------------------------------------------

    pub(super) fn extract_import(&mut self, node: Node<'t>) {
        // `importSource(node)`: a re-export's statement is read from the
        // text as written when the file's re-exports keep it (`written`).
        let statement_text = |w: &Self, n: Node<'t>| -> &'t str {
            match &w.written {
                Some(written) if node.kind() == "export_statement" => written.slice(w.src, n.start_byte(), n.end_byte()),
                _ => w.text(n),
            }
        };
        // The hook's `signature`: the statement's text, JavaScript's `trim()`.
        let import_text = util::js_trim(statement_text(self, node)).to_string();
        // typescriptExtractor.extractImport: the `source` field, quotes stripped
        // globally. A missing/empty module means the hook declined — no node.
        let Some(source_field) = node.child_by_field_name("source") else { return };
        let module_name: String = statement_text(self, source_field)
            .chars()
            .filter(|c| *c != '\'' && *c != '"')
            .collect();
        if module_name.is_empty() {
            return;
        }
        self.create_node(
            "import",
            &module_name,
            node,
            Extra { signature: Some(import_text), ..Extra::default() },
        );
        let parent = self.top_row();
        self.push_ref(parent, &module_name.clone(), edge_kind_index("imports").unwrap(), node);
        self.emit_import_binding_refs(node, parent);
    }

    fn emit_import_binding_refs(&mut self, node: Node<'t>, from_row: u32) {
        let clause = (0..node.named_child_count())
            .filter_map(|i| node.named_child(i))
            .find(|c| c.kind() == "import_clause");
        let Some(clause) = clause else { return }; // side-effect import

        let imports_kind = edge_kind_index("imports").unwrap();
        let push = |w: &mut Self, name_node: Option<Node>| {
            let Some(n) = name_node else { return };
            let name = w.text(n).to_string();
            if name.is_empty() {
                return;
            }
            w.push_ref(from_row, &name, imports_kind, n);
        };

        for child in clause.named_children(&mut clause.walk()) {
            match child.kind() {
                "identifier" => push(self, Some(child)),
                "named_imports" => {
                    for spec in child.named_children(&mut child.walk()) {
                        if spec.kind() != "import_specifier" {
                            continue;
                        }
                        let n = spec
                            .child_by_field_name("alias")
                            .or_else(|| spec.child_by_field_name("name"))
                            .or_else(|| spec.named_child(0));
                        push(self, n);
                    }
                }
                "namespace_import" => {
                    let n = (0..child.named_child_count())
                        .filter_map(|k| child.named_child(k))
                        .find(|c| c.kind() == "identifier")
                        .or_else(|| child.named_child(0));
                    push(self, n);
                }
                _ => {}
            }
        }
    }

    pub(super) fn emit_re_export_refs(&mut self, node: Node<'t>) {
        let from_row = self.top_row();
        let clause = (0..node.named_child_count())
            .filter_map(|i| node.named_child(i))
            .find(|c| c.kind() == "export_clause");
        let Some(clause) = clause else { return }; // `export * from './y'`
        let imports_kind = edge_kind_index("imports").unwrap();
        for spec in clause.named_children(&mut clause.walk()) {
            if spec.kind() != "export_specifier" {
                continue;
            }
            let name_node = spec.child_by_field_name("name").or_else(|| spec.named_child(0));
            let Some(n) = name_node else { continue };
            let name = self.text(n).to_string();
            if name.is_empty() || name == "default" {
                continue;
            }
            self.push_ref(from_row, &name, imports_kind, n);
        }
    }

    // --- extractCall (TS/JS generic tail) -------------------------------------------------

    /// Identifier-rooted member chains have no inferred property type (#1566),
    /// including host API chains (#1707). Keep the existing window namespace
    /// escape; call-result and `this` receivers are outside this guard.
    fn is_unresolved_member_chain(&self, receiver: Node<'t>) -> bool {
        let mut cur = receiver;
        if !matches!(cur.kind(), "member_expression" | "subscript_expression") {
            return false;
        }
        while matches!(cur.kind(), "member_expression" | "subscript_expression") {
            match cur.child_by_field_name("object") {
                Some(next) => cur = next,
                None => return false,
            }
        }
        cur.kind() == "identifier" && self.text(cur) != "window"
    }

    pub(super) fn extract_call(&mut self, node: Node<'t>) {
        if self.stack.is_empty() {
            return;
        }
        // ArkTS takes extractCall's ArkTS branch and its generic path, none
        // of the TS/JS chain rules below (tsjs/arkts.rs).
        if self.variant == Variant::Arkts {
            self.extract_arkts_call(node);
            return;
        }
        let raw = node.child_by_field_name("function").or_else(|| node.named_child(0));
        let func = raw.map(|f| self.peel_await_callee(f));
        // Where the reference sits: the call, or the callee an `await` was
        // peeled off (`await f<T>(x)` starts at `await`; the call to `f`
        // starts where `f` does, as in `await f(x)`). Mirrors refStart.
        let mut at = match (raw, func) {
            (Some(r), Some(f)) if r.id() != f.id() => f,
            _ => node,
        };
        let mut callee_name = String::new();

        if let Some(func) = func {
            if func.kind() == "member_expression" {
                let property = func
                    .child_by_field_name("property")
                    .or_else(|| func.child_by_field_name("field"))
                    .or_else(|| func.named_child(1));
                if let Some(property) = property {
                    // Locate multiline calls at the method name, while keeping
                    // existing columns for calls on one line. Mirrors refStart.
                    if property.start_position().row > at.start_position().row {
                        at = property;
                    }
                    let method_name = self.text(property);
                    let receiver = func
                        .child_by_field_name("object")
                        .or_else(|| func.child_by_field_name("operand"))
                        .or_else(|| func.child_by_field_name("argument"))
                        .or_else(|| func.named_child(0))
                        // Look through `(x)`, `x!`, `(x as T)`, `(await f())`
                        // (mirrors peelTsJsReceiver).
                        .map(peel_receiver);
                    // Literal receivers call builtins, never project symbols (#1230).
                    if let Some(r) = receiver {
                        if is_literal_receiver(r.kind()) {
                            return;
                        }
                    }
                    let recv_ident = receiver.filter(|r| {
                        matches!(r.kind(), "identifier" | "simple_identifier" | "field_identifier")
                    });
                    if let Some(r) = recv_ident {
                        let receiver_name = self.text(r);
                        if !matches!(receiver_name, "self" | "this" | "cls" | "super") {
                            callee_name = format!("{receiver_name}.{method_name}");
                        } else {
                            callee_name = method_name.to_string();
                        }
                    } else if receiver.is_some_and(|r| self.is_unresolved_member_chain(r)) {
                        // Retain the call site for effects without guessing a
                        // project method. Mirrors the TS extraction path.
                        // `.replace(/\s+/g, '').replace(/\?\./g, '.')`, in that
                        // order, then three links or more.
                        let chain = super::strip_js_space(self.text(func)).replace("?.", ".");
                        callee_name = if is_member_chain(&chain, 3) {
                            chain
                        } else {
                            at = property;
                            format!("{UNNAMED_RECEIVER}{method_name}")
                        };
                    } else if let Some(field) = receiver.and_then(|r| self.this_field_of(r)) {
                        // `this.<field>.<method>()` — keep the field so the
                        // resolver can read its declared type (#1496). Mirrors
                        // TreeSitterExtractor.extractCall.
                        callee_name = format!("this.{field}.{method_name}");
                    } else if let Some(element) = receiver.and_then(|r| self.this_subscript_of(r)) {
                        // `this.<field>[k].<method>()` — an element of the
                        // field, typed by the resolver from the field's
                        // declaration; `this['svc']` is the field itself.
                        // Mirrors TreeSitterExtractor.extractCall.
                        callee_name = format!("{element}.{method_name}");
                    } else if let Some(r) = receiver.filter(|r| r.kind() == "call_expression") {
                        // Call receiver — `make().run()` (#1683): keep the inner
                        // callee as `<inner>().<method>`, or no receiver when it
                        // is not a plain name / member chain. Mirrors
                        // TreeSitterExtractor.extractCall.
                        callee_name = match self.plain_inner_callee(r) {
                            Some(inner) => format!("{inner}().{method_name}"),
                            None => {
                                at = property;
                                format!("{UNNAMED_RECEIVER}{method_name}")
                            }
                        };
                    } else if let Some(r) = receiver.filter(|r| r.kind() == "new_expression") {
                        // Constructor receiver — `new Runner().run()`: keep the
                        // class as `new <Class>().<method>` so the resolver
                        // resolves the method on it or nowhere; a constructor that
                        // is not a plain name / member chain names no receiver.
                        // Mirrors TreeSitterExtractor.extractCall.
                        let ctor = r
                            .child_by_field_name("constructor")
                            .and_then(|c| Self::plain_member_name(self.text(c)));
                        // `new this.constructor().copy(this)`, a static
                        // `new this().init()`: an instance of the enclosing
                        // class keeps the bare method name, as a call on
                        // `this` does.
                        callee_name = match ctor.as_deref() {
                            Some("this" | "this.constructor") => method_name.to_string(),
                            Some(ctor) => format!("new {ctor}().{method_name}"),
                            None => {
                                at = property;
                                format!("{UNNAMED_RECEIVER}{method_name}")
                            }
                        };
                    } else if receiver.is_some_and(|r| !keeps_bare_receiver(r, self.src)) {
                        // An expression receiver with no name
                        // (`(a ?? b).map()`, `f().list.map()`), never the
                        // bare method name. Mirrors
                        // TreeSitterExtractor.extractCall.
                        at = property;
                        callee_name = format!("{UNNAMED_RECEIVER}{method_name}");
                    } else {
                        callee_name = method_name.to_string();
                    }
                }
            } else {
                // A callee that names nothing (a call, a function, a
                // subscript) is no reference. Mirrors tsJsCalleeName.
                match self.callee_name_of(func) {
                    Some((name, name_at)) => {
                        callee_name = name;
                        at = name_at;
                    }
                    None => return,
                }
            }
        }

        // Parenthesized-callee normalization (`(fn)()` → fn).
        if !callee_name.is_empty() {
            if let Some(c) = util::paren_conversion().captures(&callee_name) {
                callee_name = c[1].to_string();
            }
        }

        if !callee_name.is_empty() {
            self.push_call_ref(&callee_name.clone(), at);
        }
    }

    /// The name a non-member callee writes, past `(fn)`, `fn!`, `(fn as F)`,
    /// `await` and a tag's type arguments (`css<Props>`), or None for one that
    /// names nothing: a call, a function, a subscript, `(0, fn)`. A dotted
    /// chain keeps its text, `(a.b)()` → `a.b`. The node is where the name
    /// starts, or the final property when it spans lines. Mirrors tsJsCalleeName.
    fn callee_name_of(&self, func: Node<'t>) -> Option<(String, Node<'t>)> {
        let mut cur = peel_receiver(func);
        while cur.kind() == "instantiation_expression" {
            let inner = cur.child_by_field_name("function").or_else(|| cur.named_child(0))?;
            cur = peel_receiver(inner);
        }
        match cur.kind() {
            "identifier" | "super" | "import" => Some((self.text(cur).to_string(), cur)),
            "member_expression" => {
                let chain = super::strip_js_space(self.text(cur));
                let at = cur.child_by_field_name("property")
                    .filter(|p| p.start_position().row > cur.start_position().row)
                    .unwrap_or(cur);
                util::dotted_chain().is_match(&chain).then_some((chain, at))
            }
            _ => None,
        }
    }

    // --- extractInstantiation -----------------------------------------------------------

    /// `this.<field>` as a member_expression receiver → Some(field) (#1496, #1987).
    fn this_field_of(&self, receiver: Node<'t>) -> Option<String> {
        if receiver.kind() != "member_expression" {
            return None;
        }
        let object = receiver.child_by_field_name("object")?;
        let property = receiver.child_by_field_name("property")?;
        // An ES private field (`this.#items`) keeps its `#` (#1987).
        if object.kind() != "this"
            || !matches!(property.kind(), "property_identifier" | "private_property_identifier")
        {
            return None;
        }
        Some(self.text(property).to_string())
    }

    /// A receiver subscripting the enclosing class's object: `this.<field>[k]`
    /// → `this.<field>[]`, `this['svc']` → `this.svc`; None for any other
    /// subscript. Mirrors tsThisSubscriptReceiver.
    fn this_subscript_of(&self, receiver: Node<'t>) -> Option<String> {
        if receiver.kind() != "subscript_expression" {
            return None;
        }
        let object = peel_receiver(receiver.child_by_field_name("object")?);
        if object.kind() == "this" {
            let key = self.quoted_identifier(receiver.child_by_field_name("index")?)?;
            return Some(format!("this.{key}"));
        }
        self.this_field_of(object).map(|field| format!("this.{field}[]"))
    }

    /// `await f<T>(x)` parses with `await f` as the callee (#2586), and a
    /// prefix operator over a generic call the same way
    /// (`!settings.get<boolean>('X')`, `void apiRequest<T>()`); the call is to
    /// `f`. Peels every `await` and prefix operator, skipping a comment written
    /// after an `await`. TS-family only. Mirrors peelTsPrefixedCallee.
    fn peel_await_callee(&self, node: Node<'t>) -> Node<'t> {
        if !self.variant.is_ts() {
            return node;
        }
        let mut cur = node;
        loop {
            let inner = match cur.kind() {
                "unary_expression" => cur.child_by_field_name("argument"),
                "await_expression" => {
                    let mut walker = cur.walk();
                    let found = cur.named_children(&mut walker).find(|c| c.kind() != "comment");
                    found
                }
                _ => break,
            };
            let Some(inner) = inner else { break };
            cur = inner;
        }
        cur
    }

    /// The callee of a call-expression receiver when it is a plain identifier
    /// or member chain (`make`, `d.setdefault`), whitespace stripped (#1683).
    fn plain_inner_callee(&self, call: Node<'t>) -> Option<String> {
        let inner = self.peel_await_callee(call.child_by_field_name("function")?);
        Self::plain_member_name(self.text(inner))
    }

    /// `text.replace(/\s+/g, '')` tested against
    /// `/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/`: JavaScript's `\s`,
    /// ASCII `\w`. Some(the stripped text) when it is a plain name or member chain.
    fn plain_member_name(source: &str) -> Option<String> {
        let text = super::strip_js_space(source);
        is_member_chain(&text, 1).then_some(text)
    }

    pub(super) fn extract_instantiation(&mut self, node: Node<'t>) {
        if self.stack.is_empty() {
            return;
        }
        let ctor = node
            .child_by_field_name("constructor")
            .or_else(|| node.child_by_field_name("type"))
            .or_else(|| node.child_by_field_name("name"))
            .or_else(|| node.named_child(0));
        let Some(ctor) = ctor else { return };

        let mut class_name = self.text(ctor).to_string();
        // `new Map<K, V>()` → Map.
        if let Some(lt) = class_name.find('<') {
            if lt > 0 {
                class_name.truncate(lt);
            }
        }
        // `new ns.Foo()` → Foo.
        let last_dot = class_name
            .rfind('.')
            .map(|i| i as isize)
            .unwrap_or(-1)
            .max(class_name.rfind("::").map(|i| i as isize).unwrap_or(-1));
        if last_dot >= 0 {
            class_name = class_name[(last_dot as usize + 1)..].to_string();
            // TS: .replace(/^[:.]/, '') — one leading colon-or-dot.
            if class_name.starts_with(':') || class_name.starts_with('.') {
                class_name.remove(0);
            }
        }
        let class_name = util::js_trim(&class_name).to_string();
        if !class_name.is_empty() {
            let from = self.top_row();
            self.push_ref(from, &class_name, edge_kind_index("instantiates").unwrap(), node);
        }
    }

    // --- extractDecoratorsFor --------------------------------------------------------------

    pub(super) fn extract_decorators_for(&mut self, decl: Node<'t>, decorated_row: u32) {
        // 1. Direct children (method/property style).
        for child in decl.named_children(&mut decl.walk()) {
            self.consider_decorator(child, decorated_row);
            if child.kind() == "modifiers" {
                for m in child.named_children(&mut child.walk()) {
                    self.consider_decorator(m, decorated_row);
                }
            }
        }
        // 2. Preceding siblings (TypeScript class style), stopping at the
        //    first non-decorator so an earlier declaration's decorators never
        //    leak in. Matching by startIndex, not object identity.
        // Walked back from the declaration itself. Finding its place first, by counting the
        // parent's children from the start, cost each declaration as much as it has
        // siblings before it: a file of twenty thousand took minutes.
        // ArkTS reads the run of decorators before it from the pre-pass.
        if self.variant == Variant::Arkts {
            self.consider_preceding_decorators(decl, decorated_row);
            return;
        }
        let mut sibling = decl.prev_named_sibling();
        while let Some(sib) = sibling {
            if !matches!(sib.kind(), "decorator" | "annotation" | "marker_annotation") {
                break;
            }
            self.consider_decorator(sib, decorated_row);
            sibling = sib.prev_named_sibling();
        }
    }

    /// ArkTS: extract_decorators_for's second pass, the `decorator` siblings
    /// right before the declaration, nearest first, read from the pre-pass
    /// instead of walking prev_named_sibling (which rescans the parent's
    /// children from the root each time). The grammar has no `annotation` or
    /// `marker_annotation`, so a run of `decorator`s is what the walk stops at.
    fn consider_preceding_decorators(&mut self, decl: Node<'t>, decorated_row: u32) {
        let run: Vec<Node<'t>> = match self.arkts.as_ref() {
            Some(tree) => tree.decorators_before(decl).to_vec(),
            None => return,
        };
        for sib in run.into_iter().rev() {
            self.consider_decorator(sib, decorated_row);
        }
    }

    fn consider_decorator(&mut self, n: Node<'t>, decorated_row: u32) {
        if !matches!(n.kind(), "decorator" | "annotation" | "marker_annotation" | "attribute") {
            return;
        }
        let mut target: Option<Node> = None;
        for child in n.named_children(&mut n.walk()) {
            if child.kind() == "call_expression" {
                target = child.child_by_field_name("function").or_else(|| child.named_child(0));
                if target.is_some() {
                    break;
                }
            }
            if matches!(
                child.kind(),
                "identifier" | "member_expression" | "scoped_identifier" | "navigation_expression"
                    | "user_type" | "type_identifier"
            ) {
                target = Some(child);
                break;
            }
        }
        let Some(target) = target else { return };
        let mut name = self.text(target).to_string();
        if let Some(lt) = name.find('<') {
            if lt > 0 {
                name.truncate(lt);
            }
        }
        let last_dot = name
            .rfind('.')
            .map(|i| i as isize)
            .unwrap_or(-1)
            .max(name.rfind("::").map(|i| i as isize).unwrap_or(-1));
        if last_dot >= 0 {
            name = name[(last_dot as usize + 1)..].to_string();
            if name.starts_with(':') || name.starts_with('.') {
                name.remove(0);
            }
        }
        let name = util::js_trim(&name).to_string();
        if name.is_empty() {
            return;
        }
        self.push_ref(decorated_row, &name, edge_kind_index("decorates").unwrap(), n);
    }

    // --- extractInheritance (TS/JS clauses) ---------------------------------------------------

    pub(super) fn extract_inheritance(&mut self, node: Node<'t>, class_row: u32) {
        stack_guard!();
        let extends_kind = edge_kind_index("extends").unwrap();
        let implements_kind = edge_kind_index("implements").unwrap();
        for child in node.named_children(&mut node.walk()) {
            match child.kind() {
                // TS `extends_clause` (the other spellings are other grammars').
                "extends_clause" | "superclass" | "base_clause" | "extends_interfaces" => {
                    if let Some(target) = child.named_child(0) {
                        let name = self.supertype_name(target);
                        self.push_ref(class_row, &name, extends_kind, target);
                    }
                }
                "implements_clause" | "class_interface_clause" | "super_interfaces" | "interfaces" => {
                    for iface in child.named_children(&mut child.walk()) {
                        let name = self.supertype_name(iface);
                        self.push_ref(class_row, &name, implements_kind, iface);
                    }
                }
                // TS `interface Repo<T> extends Base, ns.Shape, Store<T>` — each
                // supertype is a `type` of the clause; a `generic_type` is named
                // by its `name` field (`Store`, never `Store<T>`).
                "extends_type_clause" => {
                    let mut cursor = child.walk();
                    let targets: Vec<Node<'t>> = child.children_by_field_name("type", &mut cursor).collect();
                    for target in targets {
                        let named = if target.kind() == "generic_type" {
                            target.child_by_field_name("name").unwrap_or(target)
                        } else {
                            target
                        };
                        let name = self.text(named).to_string();
                        self.push_ref(class_row, &name, extends_kind, target);
                    }
                }
                // JS `class Foo extends Bar` — class_heritage holds a bare
                // identifier without an extends_clause wrapper.
                "identifier" | "type_identifier" if node.kind() == "class_heritage" => {
                    let name = self.text(child).to_string();
                    self.push_ref(class_row, &name, extends_kind, child);
                }
                // TS class_heritage wraps extends/implements — recurse.
                "field_declaration_list" | "class_heritage" => {
                    self.extract_inheritance(child, class_row);
                }
                _ => {}
            }
        }
    }

    /// supertypeName — a parameterized supertype (`generic_type`) by the name
    /// before its type arguments: `Store` for `implements Store<string>`.
    fn supertype_name(&self, node: Node<'t>) -> String {
        if node.kind() == "generic_type" {
            let named = (0..node.named_child_count())
                .filter_map(|j| node.named_child(j))
                .find(|c| c.kind() != "type_arguments");
            if let Some(named) = named {
                return self.text(named).to_string();
            }
        }
        self.text(node).to_string()
    }

    // --- type annotations (#381 — TS family only) ----------------------------------------------

    pub(super) fn extract_type_annotations(&mut self, node: Node<'t>, from_row: u32) {
        if !self.variant.is_ts() {
            return;
        }
        if let Some(params) = node.child_by_field_name("parameters") {
            self.extract_type_refs_from_subtree(params, from_row);
        }
        if let Some(ret) = node.child_by_field_name("return_type") {
            self.extract_type_refs_from_subtree(ret, from_row);
        }
        let type_annotation = (0..node.named_child_count())
            .filter_map(|i| node.named_child(i))
            .find(|c| c.kind() == "type_annotation");
        if let Some(ta) = type_annotation {
            self.extract_type_refs_from_subtree(ta, from_row);
        }
    }

    pub(super) fn extract_variable_type_annotation(&mut self, node: Node<'t>, from_row: u32) {
        if !self.variant.is_ts() {
            return;
        }
        let type_annotation = (0..node.named_child_count())
            .filter_map(|i| node.named_child(i))
            .find(|c| c.kind() == "type_annotation");
        if let Some(ta) = type_annotation {
            self.extract_type_refs_from_subtree(ta, from_row);
        }
    }

    fn extract_type_refs_from_subtree(&mut self, node: Node<'t>, from_row: u32) {
        stack_guard!();
        if node.kind() == "type_identifier" {
            let type_name = self.text(node).to_string();
            if !type_name.is_empty() && !is_builtin_type(&type_name) {
                self.push_ref(from_row, &type_name, edge_kind_index("references").unwrap(), node);
            }
            return;
        }
        for c in node.named_children(&mut node.walk()) {
            self.extract_type_refs_from_subtree(c, from_row);
        }
    }
}

/// A class expression's head, `class Widget extends Base`: its text up to the
/// body, trailing spaces and line breaks dropped. Mirrors classExpressionHead
/// (tree-sitter.ts).
fn class_expression_head(src: &str, node: Node<'_>, body: Node<'_>) -> String {
    src[node.start_byte()..body.start_byte()]
        .trim_end_matches(|c: char| matches!(c, ' ' | '\t' | '\r' | '\n'))
        .to_string()
}

/// `.replace(/\s+/g, ' ')` for the tuple-contract signature, with
/// JavaScript's `\s`.
fn collapse_ws(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_ws = false;
    for c in s.chars() {
        if util::is_js_space(c) {
            if !in_ws {
                out.push(' ');
                in_ws = true;
            }
        } else {
            out.push(c);
            in_ws = false;
        }
    }
    out
}

/// The length of the JavaScript line terminator at `at` (`\n`, `\r`, U+2028,
/// U+2029), 0 for any other character. `at` is a character boundary or a
/// continuation byte; neither terminator's bytes can be mistaken there.
fn js_line_terminator_len(bytes: &[u8], at: usize) -> usize {
    match bytes[at] {
        b'\n' | b'\r' => 1,
        0xE2 if bytes.get(at + 1) == Some(&0x80) && matches!(bytes.get(at + 2), Some(0xA8 | 0xA9)) => 3,
        _ => 0,
    }
}

/// The end of the run of JavaScript whitespace starting at `from`.
fn skip_js_space(src: &str, from: usize) -> usize {
    let rest = &src[from..];
    from + (rest.len() - rest.trim_start_matches(util::is_js_space).len())
}

/// The statement isExportedLater tries where a line opens with `export`
/// (`after` is just past that word): `\s+(?:default\s+(NAME)\s*;?[ \t]*$|\{([^}]*)\})`
/// with JavaScript's `\s` and multiline `$`. Adds the names it exports.
fn later_export_statement<'t>(src: &'t str, after: usize, names: &mut HashSet<&'t str>) {
    let bytes = src.as_bytes();
    let at = skip_js_space(src, after);
    if at == after {
        return; // `export(?=\s)`
    }
    if bytes[at..].starts_with(b"default") {
        let name_start = skip_js_space(src, at + "default".len());
        if name_start == at + "default".len() {
            return;
        }
        let first = bytes.get(name_start).copied();
        if !first.is_some_and(|b| b.is_ascii_alphabetic() || b == b'_' || b == b'$') {
            return;
        }
        let mut name_end = name_start + 1;
        while name_end < bytes.len() && (bytes[name_end].is_ascii_alphanumeric() || bytes[name_end] == b'_' || bytes[name_end] == b'$') {
            name_end += 1;
        }
        // `\s*;?[ \t]*$`: some split of the run of whitespace after the name
        // ends at a line end. A line terminator in the run is one (`$` before
        // it), and so is the end of the text right after it; else a `;` after
        // the run, then spaces or tabs, then the end of a line or of the text.
        let run_end = skip_js_space(src, name_end);
        let mut ends = (name_end..run_end).any(|i| js_line_terminator_len(bytes, i) > 0) || run_end == bytes.len();
        if !ends && bytes[run_end] == b';' {
            let mut j = run_end + 1;
            while j < bytes.len() && (bytes[j] == b' ' || bytes[j] == b'\t') {
                j += 1;
            }
            ends = j == bytes.len() || js_line_terminator_len(bytes, j) > 0;
        }
        if ends {
            names.insert(&src[name_start..name_end]);
        }
        return;
    }
    if bytes.get(at) != Some(&b'{') {
        return;
    }
    let from = at + 1;
    let Some(close) = src[from..].find('}') else { return };
    // `found[2].match(/[0-9A-Za-z_$]+/g)`: each run of name characters.
    let inner = &bytes[from..from + close];
    let mut start: Option<usize> = None;
    for (i, &b) in inner.iter().enumerate() {
        let part = b.is_ascii_alphanumeric() || b == b'_' || b == b'$';
        match (part, start) {
            (true, None) => start = Some(i),
            (false, Some(s)) => {
                names.insert(&src[from + s..from + i]);
                start = None;
            }
            _ => {}
        }
    }
    if let Some(s) = start {
        names.insert(&src[from + s..from + close]);
    }
}

/// `/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*){k,}$/` with an ASCII `\w`:
/// `text` is a chain of at least `min_segments` dot-separated names (1 for
/// the reference's `*`, 3 for its `{2,}`).
fn is_member_chain(text: &str, min_segments: usize) -> bool {
    let mut segments = 0usize;
    for seg in text.split('.') {
        let mut bytes = seg.bytes();
        let ok = matches!(bytes.next(), Some(b) if b.is_ascii_alphabetic() || b == b'_' || b == b'$')
            && bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'$');
        if !ok {
            return false;
        }
        segments += 1;
    }
    segments >= min_segments
}

/// TS/JS wrappers that keep a member call's receiver the same object
/// (mirrors TS_JS_TRANSPARENT_RECEIVER_TYPES in tree-sitter.ts).
fn is_transparent_receiver(kind: &str) -> bool {
    matches!(
        kind,
        "parenthesized_expression"
            | "non_null_expression"
            | "as_expression"
            | "satisfies_expression"
            | "type_assertion"
            | "await_expression"
    )
}

/// Strip transparent wrappers off a receiver (mirrors peelTsJsReceiver),
/// including the grammar's `(a && b)!` parse of `a && b!`.
fn peel_receiver(node: Node<'_>) -> Node<'_> {
    let mut cur = node;
    while is_transparent_receiver(cur.kind()) {
        let mut inner = if cur.kind() == "type_assertion" {
            cur.named_child(cur.named_child_count().saturating_sub(1))
        } else {
            cur.named_child(0)
        };
        if cur.kind() == "non_null_expression" {
            while let Some(b) = inner.filter(|n| n.kind() == "binary_expression") {
                inner = b.child_by_field_name("right");
            }
        }
        match inner {
            Some(i) => cur = i,
            None => break,
        }
    }
    cur
}

/// `this` / `super`, or a member chain rooted at either or at `window`, still
/// collapse to the bare method name; a subscript anywhere in the chain does
/// not (mirrors keepsBareTsJsReceiver).
fn keeps_bare_receiver(node: Node<'_>, src: &str) -> bool {
    let mut cur = node;
    while matches!(cur.kind(), "member_expression" | "subscript_expression") {
        if cur.kind() == "subscript_expression" {
            return false;
        }
        match cur.child_by_field_name("object") {
            Some(object) => cur = peel_receiver(object),
            None => return false,
        }
    }
    match cur.kind() {
        "this" | "super" => true,
        "identifier" => &src[cur.byte_range()] == "window",
        _ => false,
    }
}
