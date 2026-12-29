import type { RequestEvidence } from './static-calls';
import type { Node as SyntaxNode } from 'web-tree-sitter';

export interface MpxProfile {
  entry?: string;
  build?: import('./build').BuildEvidence;
  dependencySnapshots?: Record<string, string>;
  mode?: string;
  env?: string;
  defines?: Record<string, string | boolean | number>;
}

export interface Site {
  path: string;
  line: number;
  column: number;
}

export interface Binding extends Site {
  key: string;
  name: string;
  kind: string;
  mount: string;
  packageRoot?: string;
  endLine?: number;
  usage?: string;
  binding?: string;
  role?: string;
  sourceMode?: string;
  targetConstructor?: string;
  helper?: string;
  reportedSize?: string;
  reportVersion?: string;
  assetPaths?: string[];
  optimizeSize?: boolean;
  optimization?: Record<string, boolean>;
  totalSize?: string;
  pluginVersion?: string;
  scoped?: boolean;
  owner?: string;
  factory?: string;
  versions?: import('./packages').VersionEvidence;
  independent?: boolean;
  enabled?: boolean | null;
  local?: string;
  default?: boolean;
  bridgeSource?: string;
  container?: string;
  document?: string;
  proxy?: boolean;
  inline?: boolean;
  watcher?: { registration: string; source: string; api: string; options: Record<string, boolean | string | number> };
  lifecycle?: { owner: string; registration: string; trigger: string };
  eventArguments?: Site[];
  localArguments?: (Site & { name: string })[];
}

export interface Relation extends Site, RequestEvidence {
  excerpt?: string;
  via?: string;
  default?: boolean;
  slot?: string;
  genericSite?: Site;
  originalTag?: string;
  tag?: string;
  parentUsage?: string;
  loader?: Record<string, string | boolean>;
  loaderMode?: string;
  request?: string;
  module?: string;
  load?: Site;
  callback?: Site;
  assignment?: Site;
  exported?: string;
  locale?: string;
  fallback?: boolean;
  scope?: string;
  accessor?: 'get' | 'set';
  storeInstance?: string;
  platform?: string;
  fallbackPlatform?: string;
  preload?: {network?: string; packages: string[]};
  asyncRoot?: string;
  condition?: string;
  placeholder?: Site & {tag: string; condition: string; dst?: string};
  alias?: string;
  role?: string;
  render?: 'client' | 'server';
  scanConfig?: string;
  pattern?: string;
  root?: string;
  stage?: number;
  priority?: number;
  reason?: string;
  candidate?: boolean;
  usages?: string[];
  action?: string;
  selector?: string;
  channel?: string;
  container?: string;
  document?: string;
  page?: string;
  directive?: string;
  expression?: string;
  prop?: string;
  model?: { prop: string; event: string; valuePath: string; filter: string };
  modelSite?: Site;
  classCandidates?: string[];
  classIncomplete?: boolean;
  loops?: (Site & { source: string; item: string; index: string; key: string; uses: (Site & { name: string; directive?: string })[] })[];
  deferred?: boolean;
  api?: string;
  fieldPath?: string;
  usage?: string;
  src: string;
  dst: string;
  kind: string;
}

export interface Unit {
  path: string;
  source: string;
  setup?: boolean;
  scriptPath?: string;
  templatePath?: string;
  configPath?: string;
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
  bind(unit: Unit, name: string, kind: string, site: Site, endLine?: number): string;
  child(unit: Unit, path: string, mount?: string): Unit | undefined;
  link(src: string, dst: string, kind: string, site: Site, usage?: string): void;
  issue(reason: string, site: Site): void;
  // AST nodes only live during this callback.
  parse(unit: Unit, visit: (root: SyntaxNode) => void): void;
}
