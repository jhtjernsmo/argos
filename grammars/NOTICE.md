# Vendored grammars

Prebuilt tree-sitter grammars (WebAssembly) for languages that `@vscode/tree-sitter-wasm` does not ship.
Each grammar keeps its own MIT license; see the upstream repositories.

| File | Built from | Source |
|---|---|---|
| tree-sitter-swift.wasm | tree-sitter-swift | npm `tree-sitter-wasms` 0.1.13 (Unlicense build) |
| tree-sitter-kotlin.wasm | tree-sitter-kotlin 0.3 | npm `tree-sitter-wasms` 0.1.13 |
| tree-sitter-dart.wasm | UserNobody14/tree-sitter-dart | npm `tree-sitter-wasms` 0.1.13 |
| tree-sitter-elixir.wasm | elixir-lang/tree-sitter-elixir | npm `tree-sitter-wasms` 0.1.13 |
| tree-sitter-scala.wasm | tree-sitter/tree-sitter-scala | npm `tree-sitter-wasms` 0.1.13 |
| tree-sitter-zig.wasm | tree-sitter-grammars/tree-sitter-zig | npm `tree-sitter-wasms` 0.1.13 |
| tree-sitter-c.wasm | tree-sitter/tree-sitter-c | npm `tree-sitter-wasms` 0.1.13 |
| tree-sitter-solidity.wasm | JoranHonig/tree-sitter-solidity | npm `tree-sitter-wasms` 0.1.13 |
| tree-sitter-lua.wasm | tree-sitter-grammars/tree-sitter-lua 0.4.1 | npm `@tree-sitter-grammars/tree-sitter-lua` 0.4.1 |

The Lua build in `tree-sitter-wasms` (ABI 13) returns broken trees once any query has been compiled,
so Lua comes from the upstream package instead. `test/languages.test.mjs` parses a sample in every
language to catch problems like that.
