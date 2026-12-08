/** Match a dotted reference against receiver prefixes without scanning every prefix per call. */
export function dottedPrefixMatcher(prefixes: ReadonlySet<string>): (reference: string) => boolean {
  interface TrieNode { terminal: boolean; children: Map<string, TrieNode> }
  const root: TrieNode = { terminal: false, children: new Map() };
  for (const prefix of prefixes) {
    let node = root;
    for (const part of prefix.split('.')) {
      let child = node.children.get(part);
      if (!child) {
        child = { terminal: false, children: new Map() };
        node.children.set(part, child);
      }
      node = child;
    }
    node.terminal = true;
  }
  return (reference: string): boolean => {
    const parts = reference.split('.');
    let node = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const child = node.children.get(parts[i]!);
      if (!child) return false;
      if (child.terminal) return true;
      node = child;
    }
    return false;
  };
}

/** Add locals assigned from any named receiver, including chains of such assignments. */
export function expandDottedReceiverAliases(source: string, names: Set<string>): void {
  interface AssignmentNode { locals: Set<string>; children: Map<string, AssignmentNode>; visited: boolean }
  const root: AssignmentNode = { locals: new Set(), children: new Map(), visited: false };
  const assignment = /^[ \t]*([A-Za-z_]\w*)[ \t]*(?::[^=\n]+)?=[ \t]*(?:await[ \t]+)?([A-Za-z_]\w*(?:[ \t]*\.[ \t]*[A-Za-z_]\w*)*)(?=[ \t]*(?:\(|$))/gm;
  for (const match of source.matchAll(assignment)) {
    let node = root;
    for (const part of match[2]!.replace(/\s+/g, '').split('.')) {
      let child = node.children.get(part);
      if (!child) {
        child = { locals: new Set(), children: new Map(), visited: false };
        node.children.set(part, child);
      }
      node = child;
    }
    node.locals.add(match[1]!);
  }
  const queue = [...names];
  for (let i = 0; i < queue.length; i++) {
    let node: AssignmentNode | undefined = root;
    for (const part of queue[i]!.split('.')) {
      node = node.children.get(part);
      if (!node) break;
    }
    if (!node) continue;
    const stack = [node];
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (current.visited) continue;
      current.visited = true;
      for (const local of current.locals) {
        if (!names.has(local)) { names.add(local); queue.push(local); }
      }
      for (const child of current.children.values()) stack.push(child);
    }
  }
}
