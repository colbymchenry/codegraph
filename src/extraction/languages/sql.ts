import type { LanguageExtractor } from '../tree-sitter-types';

// Plain SQL (`.sql`) via DerekStride/tree-sitter-sql v0.3.11 — vendored wasm,
// provenance in grammars.ts. The grammar colours a file in the viewer; what is
// indexed is read by sql-extractor.ts, from the text. Most PostgreSQL
// migrations hold syntax the grammar has no rule for, and every function body
// is one opaque string to it.
export const sqlExtractor: LanguageExtractor = {
  functionTypes: [],
  classTypes: [],
  methodTypes: [],
  interfaceTypes: [],
  structTypes: [],
  enumTypes: [],
  typeAliasTypes: [],
  importTypes: [],
  callTypes: [],
  variableTypes: [],
  nameField: 'name',
  bodyField: 'body',
  paramsField: 'parameters',
};
