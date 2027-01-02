import { getMcpServerConfig } from './shared';
import { scanTomlTableArray, serializeTomlTableBody, tomlLineBreak, type TomlArrayTable, type TomlValue } from './toml';

interface McpServer {
  index: number;
  name: string;
  disabled: boolean;
}

export interface CodegraphMcpServerInfo {
  configured: boolean;
  disabled: boolean;
}

type McpServersTomlLayout =
  // No mcp_servers key exists yet; for example, an otherwise empty config:
  //   theme = "dark"
  | { kind: 'absent'; servers: McpServer[] }
  // Servers are represented as inline tables in one TOML array:
  //   mcp_servers = [{ name = "other", command = "other-mcp" }]
  | { kind: 'inline'; servers: McpServer[]; array: Extract<TomlValue, { kind: 'array' }> }
  // Servers use TOML array-of-table headers:
  //   [[mcp_servers]]
  //   name = "other"
  //   command = "other-mcp"
  | { kind: 'tables'; servers: McpServer[]; tables: TomlArrayTable[] };

/** Vibe compares server names after replacing punctuation and trimming separators. */
function normalizeName(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]/g, '_').replace(/^[-_]+|[-_]+$/g, '').slice(0, 256);
}

function readServer(fields: ReadonlyMap<string, TomlValue>, index: number): McpServer {
  const name = fields.get('name');
  if (!name || name.kind !== 'string' || !normalizeName(name.value)) {
    throw new Error(`mcp_servers entry ${index + 1} needs a non-empty string name`);
  }

  const disabled = fields.get('disabled');
  if (disabled && disabled.kind !== 'boolean') {
    throw new Error(`mcp_servers entry ${index + 1} has a non-boolean disabled setting`);
  }
  const disabledTools = fields.get('disabled_tools');
  if (disabledTools && (disabledTools.kind !== 'array' || disabledTools.elements.some(
    (element) => element.kind !== 'string',
  ))) {
    throw new Error(`mcp_servers entry ${index + 1} has an invalid disabled_tools setting`);
  }

  return {
    index,
    name: normalizeName(name.value),
    disabled: (disabled?.kind === 'boolean' && disabled.value)
      || (disabledTools?.kind === 'array' && disabledTools.elements.some(
        (element) => element.kind === 'string' && element.value === 'codegraph_explore',
      )),
  };
}

function extractMcpServerConfig(content: string): McpServersTomlLayout {
  const root = scanTomlTableArray(content, 'mcp_servers');
  switch (root.kind) {
    case 'value': {
      if (root.value.kind !== 'array') throw new Error('mcp_servers must be an array of server tables');
      const array = root.value;
      const servers = array.elements.map((element, index) => {
        if (element.kind !== 'inline-table') {
          throw new Error(`mcp_servers entry ${index + 1} must be a table`);
        }
        return readServer(element.fields, index);
      });
      return { kind: 'inline', servers, array };
    }
    case 'table':
      throw new Error('mcp_servers must be an array of server tables');
    case 'tables': {
      const servers = root.tables.map((table, index) => readServer(table.fields, index));
      return { kind: 'tables', servers, tables: root.tables };
    }
    case 'absent':
      return { kind: 'absent', servers: [] };
  }
}

function codegraphMcpServerInfo(servers: readonly McpServer[]): CodegraphMcpServerInfo {
  const codegraphServers = servers.filter((server) => server.name === 'codegraph');
  return {
    configured: codegraphServers.length > 0,
    disabled: codegraphServers.some((server) => server.disabled),
  };
}

export function inspectCodegraphMcpServerConfig(content: string): CodegraphMcpServerInfo {
  const { servers } = extractMcpServerConfig(content);
  return codegraphMcpServerInfo(servers);
}

export function codegraphMcpServerBlock(): string {
  const { command, args, type } = getMcpServerConfig();
  return `[[mcp_servers]]\n${serializeTomlTableBody({ name: 'codegraph', transport: type, command, args })}`;
}

function inlineServer(): string {
  return `{ ${codegraphMcpServerBlock().split('\n').slice(1).join(', ')} }`;
}

function commaBetween(array: Extract<TomlValue, { kind: 'array' }>, start: number, end: number): number | undefined {
  return array.commas.find((comma) => comma >= start && comma < end);
}

/** Add the entry without reserializing the user's TOML or replacing their server. */
export function addMcpServer(
  content: string,
): { content: string; action: 'inserted' | 'unchanged'; info: CodegraphMcpServerInfo } {
  const layout = extractMcpServerConfig(content);
  const info = codegraphMcpServerInfo(layout.servers);
  if (info.configured) return { content, action: 'unchanged', info };

  let updatedContent: string;
  if (layout.kind === 'inline') {
    const elements = layout.array.elements;
    const last = elements[elements.length - 1];
    if (!last) {
      const position = layout.array.range[0] + 1;
      updatedContent = content.slice(0, position) + inlineServer() + content.slice(position);
    } else {
      const trailing = commaBetween(layout.array, last.range[1], layout.array.range[1] - 1);
      const position = trailing === undefined ? last.range[1] : trailing + 1;
      const insertion = trailing === undefined ? `, ${inlineServer()}` : ` ${inlineServer()},`;
      updatedContent = content.slice(0, position) + insertion + content.slice(position);
    }
  } else {
    const eol = tomlLineBreak(content);
    const separator = !content ? '' : !content.endsWith('\n') ? eol + eol
      : /(?:\r?\n)[ \t]*(?:\r?\n)$/.test(content) ? '' : eol;
    updatedContent = content + separator + codegraphMcpServerBlock().replace(/\n/g, eol) + eol;
  }

  const updatedInfo = inspectCodegraphMcpServerConfig(updatedContent);
  if (!updatedInfo.configured) {
    throw new Error('the codegraph mcp server could not be found in the updated TOML');
  }
  return { content: updatedContent, action: 'inserted', info: updatedInfo };
}

function removeRanges(content: string, ranges: Array<[number, number]>): string {
  let next = content;
  for (const [start, end] of ranges.sort((a, b) => b[0] - a[0])) {
    next = next.slice(0, start) + next.slice(end);
  }
  return next;
}

function removeInlineServer(content: string, layout: Extract<McpServersTomlLayout, { kind: 'inline' }>, index: number): string {
  const element = layout.array.elements[index]!;
  const next = layout.array.elements[index + 1];
  const previous = layout.array.elements[index - 1];
  const followingComma = commaBetween(layout.array, element.range[1], next?.range[0] ?? layout.array.range[1] - 1);
  const precedingComma = previous && commaBetween(layout.array, previous.range[1], element.range[0]);
  const comma = followingComma ?? precedingComma;
  if ((next || previous) && comma === undefined) throw new Error('could not locate an mcp_servers array separator');
  const ranges: Array<[number, number]> = [element.range];
  if (comma !== undefined) ranges.push([comma, comma + 1]);
  return removeRanges(content, ranges);
}

/** Remove all CodeGraph entries, leaving sibling servers and comments untouched. */
export function removeMcpServer(content: string): { content: string; action: 'removed' | 'not-found' } {
  const layout = extractMcpServerConfig(content);
  const indexes = new Set(layout.servers.filter((server) => server.name === 'codegraph').map((server) => server.index));
  if (indexes.size === 0) return { content, action: 'not-found' };

  let updatedContent = content;
  if (layout.kind === 'tables') {
    const ranges: Array<[number, number]> = [];
    for (const index of indexes) {
      for (const range of layout.tables[index]!.ranges) ranges.push(range);
    }
    updatedContent = removeRanges(content, ranges);
  } else if (layout.kind === 'inline') {
    for (const index of [...indexes].sort((a, b) => b - a)) {
      const current = extractMcpServerConfig(updatedContent);
      if (current.kind !== 'inline') throw new Error('mcp_servers changed while removing its entries');
      updatedContent = removeInlineServer(updatedContent, current, index);
    }
  }

  const { servers } = extractMcpServerConfig(updatedContent);
  if (servers.some((server) => server.name === 'codegraph')) {
    throw new Error('Remaining CodeGraph server in the updated config, aborting removal');
  }
  return { content: updatedContent, action: 'removed' };
}
