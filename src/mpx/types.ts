import type { RequestEvidence } from './static-calls';
import type { Node as SyntaxNode } from 'web-tree-sitter';

export interface MpxProfile {
  entry?: string;
  srcMode?: string;
  mode?: string;
  env?: string;
  defines?: Record<string, string | boolean | number>;
}

export interface Site {
  path: string;
  line: number;
  column: number;
}

// These facts exist only while resolving one build. The graph writer
// publishes the supported subset using CodeGraph's NodeKind and EdgeKind.
type BindingKind =
  | 'action' | 'callback' | 'cancel_token' | 'cleanup' | 'component' | 'computed' | 'customRef'
  | 'data' | 'effect_scope' | 'emitted' | 'event' | 'extended_lib' | 'extension'
  | 'extension_component' | 'external_class' | 'field' | 'function' | 'getter' | 'global_hook'
  | 'handler' | 'inject' | 'lifecycle' | 'method' | 'mixin' | 'mock' | 'mock_response' | 'module'
  | 'mutation' | 'observers' | 'package' | 'properties' | 'provide' | 'reactive'
  | 'ref' | 'registration' | 'render_debug' | 'request' | 'request_flag' | 'request_hook'
  | 'request_proxy' | 'response' | 'rn_builtin' | 'rn_component' | 'route' | 'scope_action'
  | 'shallowReactive' | 'shallowRef' | 'shallow_pattern' | 'slot' | 'state' | 'store_instance'
  | 'template' | 'template_file' | 'template_instance' | 'toRef' | 'watcher' | 'wxs_function'
  | 'wxs_module';

type RelationKind =
  | 'async_component' | 'binds' | 'calls' | 'cancels' | 'component' | 'component_candidate'
  | 'contains_effect' | 'custom_tab' | 'deletes' | 'disposes' | 'emits' | 'extended_lib'
  | 'extends_store' | 'extension' | 'fallback' | 'generic' | 'global_hook' | 'includes' | 'independent'
  | 'initializes' | 'inject' | 'injects' | 'intercepts' | 'listens' | 'may_trigger' | 'mixes'
  | 'mixin_hook' | 'mock_response' | 'mocks' | 'model' | 'mounts' | 'navigates' | 'passes'
  | 'placeholder' | 'placeholder_dependency' | 'projects' | 'provides' | 'reads' | 'receives' | 'ref'
  | 'registers' | 'registers_hook' | 'render_debug' | 'request_flag' | 'resolves' | 'response'
  | 'response_from' | 'rewrites' | 'routes_to' | 'schedules' | 'scope_action' | 'set_data_hook'
  | 'shallow_pattern' | 'subscribes' | 'tab' | 'targets' | 'template_argument' | 'template_call'
  | 'template_definition' | 'template_event' | 'unknown_tab' | 'uses' | 'via_proxy' | 'writes' | 'wxs'
  | 'wxs_call';

export interface Binding extends Site {
  key: string;
  name: string;
  kind: BindingKind;
  specifier?: string;
  mount: string;
  endLine?: number;
  usage?: string;
  binding?: string;
  role?: string;
  owner?: string;
  factory?: string;
  independent?: boolean;
  enabled?: boolean | null;
  local?: string;
  default?: boolean;
  proxy?: boolean;
  inline?: boolean;
  watcher?: { registration: string; source: string; api: string; options: Record<string, boolean | string | number> };
  lifecycle?: { owner: string; registration: string; trigger: string };
}

export interface Relation extends Site, RequestEvidence {
  via?: string;
  default?: boolean;
  slot?: string;
  genericSite?: Site;
  originalTag?: string;
  tag?: string;
  registration?: string;
  parentUsage?: string;
  loader?: Record<string, string | boolean>;
  loaderMode?: string;
  request?: string;
  fallback?: boolean;
  scope?: string;
  accessor?: 'get' | 'set';
  storeInstance?: string;
  platform?: string;
  fallbackPlatform?: string;
  asyncRoot?: string;
  condition?: string;
  placeholder?: Site & {tag: string; condition: string; dst?: string};
  alias?: string;
  role?: string;
  root?: string;
  stage?: number;
  priority?: number;
  reason?: string;
  candidate?: boolean;
  usages?: string[];
  action?: string;
  directive?: string;
  expression?: string;
  prop?: string;
  model?: { prop: string; event: string; valuePath: string; filter: string };
  modelSite?: Site;
  loops?: (Site & { source: string; item: string; index: string; key: string; uses: (Site & { name: string; directive?: string })[] })[];
  deferred?: boolean;
  api?: string;
  fieldPath?: string;
  usage?: string;
  src: string;
  dst: string;
  kind: RelationKind;
}

export interface Unit {
  path: string;
  source: string;
  setup?: boolean;
  scriptPath?: string;
  templatePath?: string;
  configPath?: string;
  /** The selected external configuration's src attribute in its SFC. */
  configSite?: Site;
  // Transitive require() inputs of the selected JSON factory.
  configInputs?: Set<string>;
  packages?: Map<string, string>;
  // Inline script padded to its original positions, or the JS/TS module itself.
  script: string;
  template: string;
  config: string;
  configJS: boolean;
  mount: string;
  // Indexed by exposed name. A null entry denotes ambiguity.
  members: Map<string, string | null>;
  imports: Map<string, {path: string; name: string}>;
  components: Map<string, string>;
}

export interface Analysis {
  sources: Map<string, string>;
  profile: MpxProfile;
  units: Map<string, Unit>;
  bindings: Map<string, Binding>;
  edges: Relation[];
  // Relative to the unit. No guessed basename matches.
  resolve(from: string, spec: string, role?: 'script' | 'component' | 'page' | 'asset'): string | undefined;
  // Creates path#name, or path?mpx-root=mount#name for a shared component.
  bind(unit: Unit, name: string, kind: BindingKind, site: Site, endLine?: number): string;
  child(unit: Unit, path: string, mount?: string): Unit | undefined;
  link(src: string, dst: string, kind: RelationKind, site: Site, usage?: string): Relation;
  issue(reason: string, site: Site): void;
  // AST nodes only live during this callback.
  parse(unit: Unit, visit: (root: SyntaxNode) => void): void;
}
