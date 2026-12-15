// Tree-sitter queries per language, compiled one pattern at a time. Every pattern must fit its
// grammar: an impossible pattern can leave later queries silently matching nothing, so the tests
// parse a sample of each language (test/languages.test.mjs).
// Captures: @def + @name for definitions (the kind comes from the pattern), @call for references,
// @import for import targets.

const TS_DEFS = [
  ['class', '(class_declaration name: (_) @name) @def'],
  ['class', '(abstract_class_declaration name: (_) @name) @def'],
  ['interface', '(interface_declaration name: (_) @name) @def'],
  ['type', '(type_alias_declaration name: (_) @name) @def'],
  ['enum', '(enum_declaration name: (_) @name) @def'],
  ['function', '(function_declaration name: (_) @name) @def'],
  ['function', '(generator_function_declaration name: (_) @name) @def'],
  ['method', '(method_definition name: (_) @name) @def'],
  ['method', '(method_signature name: (_) @name) @def'],
  ['function', '(lexical_declaration (variable_declarator name: (identifier) @name value: [(arrow_function) (function_expression)])) @def'],
  ['const', '(program (lexical_declaration (variable_declarator name: (identifier) @name value: [(object) (array) (call_expression) (new_expression)])) @def)'],
  ['const', '(program (export_statement (lexical_declaration (variable_declarator name: (identifier) @name value: [(object) (array) (call_expression) (new_expression)])) @def))'],
]
const TS_REFS = [
  '(call_expression function: (identifier) @call)',
  '(call_expression function: (member_expression property: (property_identifier) @call))',
  '(new_expression constructor: (identifier) @call)',
  '(type_identifier) @call',
]
const JSX_REFS = ['(jsx_opening_element name: (identifier) @call)', '(jsx_self_closing_element name: (identifier) @call)']
// JavaScript has no type syntax: only the shared patterns, or the grammar rejects the query.
const JS_DEFS = TS_DEFS.filter(([, q]) => !/abstract_class|interface_declaration|type_alias|enum_declaration|method_signature/.test(q))
const JS_REFS = [...TS_REFS.filter((q) => !q.includes('type_identifier')), ...JSX_REFS]
const TS_IMPORTS = ['(import_statement source: (string) @import)', '(export_statement source: (string) @import)']

export const LANGUAGES = {
  typescript: { wasm: 'tree-sitter-typescript.wasm', exts: ['.ts', '.mts', '.cts'], defs: TS_DEFS, refs: TS_REFS, imports: TS_IMPORTS },
  tsx: { wasm: 'tree-sitter-tsx.wasm', exts: ['.tsx'], defs: TS_DEFS, refs: [...TS_REFS, ...JSX_REFS], imports: TS_IMPORTS },
  javascript: { wasm: 'tree-sitter-javascript.wasm', exts: ['.js', '.mjs', '.cjs', '.jsx'], defs: JS_DEFS, refs: JS_REFS, imports: TS_IMPORTS },
  python: {
    wasm: 'tree-sitter-python.wasm',
    exts: ['.py', '.pyi'],
    defs: [
      ['class', '(class_definition name: (identifier) @name) @def'],
      ['function', '(function_definition name: (identifier) @name) @def'],
      ['const', '(module (expression_statement (assignment left: (identifier) @name)) @def)'],
    ],
    refs: ['(call function: (identifier) @call)', '(call function: (attribute attribute: (identifier) @call))', '(type (identifier) @call)'],
    imports: ['(import_statement name: (dotted_name) @import)', '(import_from_statement module_name: (_) @import)'],
  },
  rust: {
    wasm: 'tree-sitter-rust.wasm',
    exts: ['.rs'],
    defs: [
      ['function', '(function_item name: (identifier) @name) @def'],
      ['function', '(function_signature_item name: (identifier) @name) @def'],
      ['struct', '(struct_item name: (type_identifier) @name) @def'],
      ['enum', '(enum_item name: (type_identifier) @name) @def'],
      ['trait', '(trait_item name: (type_identifier) @name) @def'],
      ['impl', '(impl_item type: (type_identifier) @name) @def'],
      ['impl', '(impl_item type: (generic_type type: (type_identifier) @name)) @def'],
      ['module', '(mod_item name: (identifier) @name) @def'],
      ['type', '(type_item name: (type_identifier) @name) @def'],
      ['const', '(const_item name: (identifier) @name) @def'],
      ['const', '(static_item name: (identifier) @name) @def'],
      ['macro', '(macro_definition name: (identifier) @name) @def'],
    ],
    refs: [
      '(call_expression function: (identifier) @call)',
      '(call_expression function: (field_expression field: (field_identifier) @call))',
      '(call_expression function: (scoped_identifier name: (identifier) @call))',
      '(macro_invocation macro: (identifier) @call)',
      // Macro arguments are a flat token tree, so a call inside assert!(...) or format!(...) is a name
      // followed by its parenthesised arguments.
      '(token_tree (identifier) @call . (token_tree))',
      '(type_identifier) @call',
      '(struct_expression name: (type_identifier) @call)',
    ],
    imports: ['(use_declaration argument: (_) @import)', '(mod_item name: (identifier) @import !body)'],
  },
  go: {
    wasm: 'tree-sitter-go.wasm',
    exts: ['.go'],
    defs: [
      ['function', '(function_declaration name: (identifier) @name) @def'],
      ['method', '(method_declaration name: (field_identifier) @name) @def'],
      ['type', '(type_spec name: (type_identifier) @name) @def'],
    ],
    refs: ['(call_expression function: (identifier) @call)', '(call_expression function: (selector_expression field: (field_identifier) @call))', '(type_identifier) @call'],
    imports: ['(import_spec path: (_) @import)'],
  },
  java: {
    wasm: 'tree-sitter-java.wasm',
    exts: ['.java'],
    defs: [
      ['class', '(class_declaration name: (identifier) @name) @def'],
      ['interface', '(interface_declaration name: (identifier) @name) @def'],
      ['enum', '(enum_declaration name: (identifier) @name) @def'],
      ['class', '(record_declaration name: (identifier) @name) @def'],
      ['method', '(method_declaration name: (identifier) @name) @def'],
      ['method', '(constructor_declaration name: (identifier) @name) @def'],
    ],
    refs: ['(method_invocation name: (identifier) @call)', '(object_creation_expression type: (type_identifier) @call)', '(type_identifier) @call'],
    imports: ['(import_declaration (scoped_identifier) @import)'],
  },
  csharp: {
    wasm: 'tree-sitter-c-sharp.wasm',
    exts: ['.cs'],
    defs: [
      ['class', '(class_declaration name: (identifier) @name) @def'],
      ['interface', '(interface_declaration name: (identifier) @name) @def'],
      ['struct', '(struct_declaration name: (identifier) @name) @def'],
      ['enum', '(enum_declaration name: (identifier) @name) @def'],
      ['class', '(record_declaration name: (identifier) @name) @def'],
      ['method', '(method_declaration name: (identifier) @name) @def'],
      ['method', '(constructor_declaration name: (identifier) @name) @def'],
    ],
    refs: [
      '(invocation_expression function: (identifier) @call)',
      '(invocation_expression function: (member_access_expression name: (identifier) @call))',
      '(object_creation_expression type: (identifier) @call)',
    ],
    imports: ['(using_directive (_) @import)'],
  },
  cpp: {
    wasm: 'tree-sitter-cpp.wasm',
    exts: ['.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.hh', '.hxx'],
    defs: [
      ['function', '(function_definition declarator: (function_declarator declarator: (identifier) @name)) @def'],
      ['method', '(function_definition declarator: (function_declarator declarator: (field_identifier) @name)) @def'],
      ['method', '(function_definition declarator: (function_declarator declarator: (qualified_identifier name: (identifier) @name))) @def'],
      ['class', '(class_specifier name: (type_identifier) @name body: (_)) @def'],
      ['struct', '(struct_specifier name: (type_identifier) @name body: (_)) @def'],
      ['enum', '(enum_specifier name: (type_identifier) @name body: (_)) @def'],
      ['module', '(namespace_definition name: (_) @name) @def'],
    ],
    refs: [
      '(call_expression function: (identifier) @call)',
      '(call_expression function: (field_expression field: (field_identifier) @call))',
      '(call_expression function: (qualified_identifier name: (identifier) @call))',
      '(type_identifier) @call',
    ],
    imports: ['(preproc_include path: (_) @import)'],
  },
  ruby: {
    wasm: 'tree-sitter-ruby.wasm',
    exts: ['.rb'],
    defs: [
      ['method', '(method name: (_) @name) @def'],
      ['method', '(singleton_method name: (_) @name) @def'],
      ['class', '(class name: (_) @name) @def'],
      ['module', '(module name: (_) @name) @def'],
    ],
    refs: ['(call method: (identifier) @call)', '(constant) @call'],
    imports: [],
  },
  php: {
    wasm: 'tree-sitter-php.wasm',
    exts: ['.php'],
    defs: [
      ['function', '(function_definition name: (name) @name) @def'],
      ['class', '(class_declaration name: (name) @name) @def'],
      ['interface', '(interface_declaration name: (name) @name) @def'],
      ['trait', '(trait_declaration name: (name) @name) @def'],
      ['method', '(method_declaration name: (name) @name) @def'],
    ],
    refs: ['(function_call_expression function: (name) @call)', '(member_call_expression name: (name) @call)', '(object_creation_expression (name) @call)'],
    imports: ['(namespace_use_clause (_) @import)'],
  },
  bash: {
    wasm: 'tree-sitter-bash.wasm',
    exts: ['.sh', '.bash'],
    defs: [['function', '(function_definition name: (word) @name) @def']],
    refs: ['(command name: (command_name (word) @call))'],
    imports: [],
  },
}


// Grammars vendored in /grammars (from the tree-sitter-wasms build, see grammars/NOTICE.md).
const VENDORED = {
  swift: {
    wasm: 'tree-sitter-swift.wasm',
    exts: ['.swift'],
    defs: [
      ['class', '(class_declaration name: (type_identifier) @name) @def'],
      ['class', '(class_declaration name: (user_type (type_identifier) @name)) @def'],
      ['interface', '(protocol_declaration name: (type_identifier) @name) @def'],
      ['function', '(function_declaration name: (simple_identifier) @name) @def'],
      ['method', '(protocol_function_declaration name: (simple_identifier) @name) @def'],
      ['method', '(init_declaration) @def @name'],
      ['type', '(typealias_declaration name: (type_identifier) @name) @def'],
      ['const', '(source_file (property_declaration name: (pattern bound_identifier: (simple_identifier) @name)) @def)'],
      ['const', '(class_body (property_declaration name: (pattern bound_identifier: (simple_identifier) @name)) @def)'],
    ],
    refs: [
      '(call_expression (simple_identifier) @call)',
      '(call_expression (navigation_expression suffix: (navigation_suffix suffix: (simple_identifier) @call)))',
      '(user_type (type_identifier) @call)',
    ],
    imports: ['(import_declaration (identifier) @import)'],
  },
  kotlin: {
    wasm: 'tree-sitter-kotlin.wasm',
    exts: ['.kt', '.kts'],
    defs: [
      ['class', '(class_declaration (type_identifier) @name) @def'],
      ['class', '(object_declaration (type_identifier) @name) @def'],
      ['function', '(function_declaration (simple_identifier) @name) @def'],
      ['type', '(type_alias (type_identifier) @name) @def'],
      ['const', '(source_file (property_declaration (variable_declaration (simple_identifier) @name)) @def)'],
    ],
    refs: [
      '(call_expression (simple_identifier) @call)',
      '(call_expression (navigation_expression (navigation_suffix (simple_identifier) @call)))',
      '(user_type (type_identifier) @call)',
    ],
    imports: ['(import_header (identifier) @import)'],
  },
  dart: {
    wasm: 'tree-sitter-dart.wasm',
    exts: ['.dart'],
    defs: [
      ['class', '(class_definition name: (identifier) @name) @def'],
      ['enum', '(enum_declaration name: (identifier) @name) @def'],
      ['class', '(mixin_declaration (identifier) @name) @def'],
      ['class', '(extension_declaration name: (identifier) @name) @def'],
      ['function', '((function_signature name: (identifier) @name) @def . (function_body) @body)'],
      ['method', '((method_signature (function_signature name: (identifier) @name)) @def . (function_body) @body)'],
      ['method', '(declaration (function_signature name: (identifier) @name)) @def'],
    ],
    refs: ['(type_identifier) @call', '(expression_statement (identifier) @call . (selector))', '(selector (unconditional_assignable_selector (identifier) @call))'],
    imports: ['(import_specification (configurable_uri (uri (string_literal) @import)))'],
  },
  lua: {
    wasm: 'tree-sitter-lua.wasm', // @tree-sitter-grammars/tree-sitter-lua 0.4.1 (the tree-sitter-wasms build breaks once a query is compiled)
    exts: ['.lua'],
    defs: [
      ['function', '(function_declaration name: (identifier) @name) @def'],
      ['function', '(function_declaration name: (dot_index_expression field: (identifier) @name)) @def'],
      ['method', '(function_declaration name: (method_index_expression method: (identifier) @name)) @def'],
    ],
    refs: [
      '(function_call name: (identifier) @call)',
      '(function_call name: (dot_index_expression field: (identifier) @call))',
      '(function_call name: (method_index_expression method: (identifier) @call))',
    ],
    imports: ['(function_call name: (identifier) @_r arguments: (arguments (string content: (string_content) @import)) (#eq? @_r "require"))'],
  },
  elixir: {
    wasm: 'tree-sitter-elixir.wasm',
    exts: ['.ex', '.exs'],
    defs: [
      ['module', '(call target: (identifier) @_k (arguments (alias) @name) (#match? @_k "^(defmodule|defprotocol|defimpl)$")) @def'],
      ['function', '(call target: (identifier) @_k (arguments (call target: (identifier) @name)) (#match? @_k "^(def|defp|defmacro|defmacrop|defguard)$")) @def'],
      ['function', '(call target: (identifier) @_k (arguments (identifier) @name) (#match? @_k "^(def|defp)$")) @def'],
    ],
    refs: [
      '(call target: (identifier) @call (#not-match? @call "^(def|defp|defmodule|defmacro|defmacrop|defguard|defprotocol|defimpl|defstruct|alias|import|use|require|if|unless|case|cond|with|for|fn|quote)$"))',
      '(call target: (dot right: (identifier) @call))',
    ],
    imports: ['(call target: (identifier) @_k (arguments (alias) @import) (#match? @_k "^(alias|import|use|require)$"))'],
  },
  scala: {
    wasm: 'tree-sitter-scala.wasm',
    exts: ['.scala', '.sc'],
    defs: [
      ['class', '(class_definition name: (identifier) @name) @def'],
      ['class', '(object_definition name: (identifier) @name) @def'],
      ['trait', '(trait_definition name: (identifier) @name) @def'],
      ['function', '(function_definition name: (identifier) @name) @def'],
      ['type', '(type_definition name: (type_identifier) @name) @def'],
      ['const', '(compilation_unit (val_definition pattern: (identifier) @name) @def)'],
    ],
    refs: ['(call_expression function: (identifier) @call)', '(call_expression function: (field_expression field: (identifier) @call))', '(type_identifier) @call'],
    imports: ['(import_declaration path: (_) @import)'],
  },
  zig: {
    wasm: 'tree-sitter-zig.wasm',
    exts: ['.zig'],
    defs: [
      ['function', '(function_declaration name: (identifier) @name) @def'],
      ['struct', '(variable_declaration (identifier) @name [(struct_declaration) (enum_declaration) (union_declaration)]) @def'],
    ],
    refs: ['(call_expression function: (identifier) @call)', '(call_expression function: (field_expression member: (identifier) @call))'],
    imports: ['(builtin_function (builtin_identifier) @_b (arguments (string (string_content) @import)) (#eq? @_b "@import"))'],
  },
  c: {
    wasm: 'tree-sitter-c.wasm',
    exts: ['.c'],
    defs: [
      ['function', '(function_definition declarator: (function_declarator declarator: (identifier) @name)) @def'],
      ['function', '(function_definition declarator: (pointer_declarator declarator: (function_declarator declarator: (identifier) @name))) @def'],
      ['struct', '(struct_specifier name: (type_identifier) @name body: (_)) @def'],
      ['enum', '(enum_specifier name: (type_identifier) @name body: (_)) @def'],
      ['type', '(type_definition declarator: (type_identifier) @name) @def'],
    ],
    refs: ['(call_expression function: (identifier) @call)', '(call_expression function: (field_expression field: (field_identifier) @call))', '(type_identifier) @call'],
    imports: ['(preproc_include path: (_) @import)'],
  },
  solidity: {
    wasm: 'tree-sitter-solidity.wasm',
    exts: ['.sol'],
    defs: [
      ['class', '(contract_declaration name: (identifier) @name) @def'],
      ['interface', '(interface_declaration name: (identifier) @name) @def'],
      ['class', '(library_declaration name: (identifier) @name) @def'],
      ['function', '(function_definition name: (identifier) @name) @def'],
      ['function', '(modifier_definition name: (identifier) @name) @def'],
      ['struct', '(struct_declaration name: (identifier) @name) @def'],
      ['type', '(event_definition name: (identifier) @name) @def'],
    ],
    refs: ['(call_expression function: (identifier) @call)', '(call_expression function: (member_expression property: (identifier) @call))'],
    imports: ['(import_directive source: (string) @import)'],
  },
}
for (const [id, spec] of Object.entries(VENDORED)) LANGUAGES[id] = { ...spec, vendored: true }

const BY_EXT = new Map(Object.entries(LANGUAGES).flatMap(([id, l]) => l.exts.map((e) => [e, id])))

/** Code files without a grammar here; they get the line-based fallback parser. */
export const FALLBACK = 'fallback'
/** Markdown documents; their headings become sections. */
export const DOCS = 'markdown'
const DOCS_EXTS = new Set(['.md', '.mdx', '.markdown'])
const FALLBACK_EXTS = new Set([
  '.gd', '.m', '.mm', '.ml', '.mli', '.hs', '.clj', '.cljs', '.erl', '.hrl', '.r', '.jl', '.nim', '.v', '.pl', '.pm',
  '.ps1', '.psm1', '.vue', '.svelte', '.sql', '.proto', '.graphql', '.gql', '.tf', '.fs', '.fsx', '.vb', '.cr', '.d',
  '.pas', '.f90', '.groovy', '.gradle', '.coffee', '.rkt', '.scm', '.lisp', '.el', '.tcl', '.hx', '.odin', '.gleam',
  '.mojo', '.cob', '.ada', '.adb', '.purs', '.re', '.res', '.elm', '.cs.uxml', '.shader', '.hlsl', '.glsl', '.wgsl',
])

/** Language id for a path: a grammar id, FALLBACK for other code files, DOCS for Markdown, or null for the rest. */
export function languageFor(file) {
  const dot = file.lastIndexOf('.')
  if (dot < 0) return null
  const ext = file.slice(dot).toLowerCase()
  return BY_EXT.get(ext) ?? (FALLBACK_EXTS.has(ext) ? FALLBACK : DOCS_EXTS.has(ext) ? DOCS : null)
}
