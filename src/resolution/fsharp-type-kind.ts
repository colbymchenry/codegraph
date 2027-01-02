/** What kind of type a declaration is, as its attributes and the words it is declared with say. */
import type { Node } from '../types';
import { lastSegmentOf } from './dotted-path';
import { NO_TRAIT_TOLD, type TypeTraits } from './dotnet-type';

/** An F# decorator as the extractor records an attribute: its name, and its arguments (`CompiledName(["Apply"])`). */
function attributeOf(decorator: string): { name: string; args: string[] } {
  const open = decorator.indexOf('(');
  return open < 0 ? { name: decorator, args: [] } : { name: decorator.slice(0, open), args: JSON.parse(decorator.slice(open + 1, -1)) as string[] };
}

/** What `node` writes the attribute `attribute` with, its name with or without the `Attribute` suffix; null for one that has no such attribute. */
export function attributeArguments(node: Node, attribute: string): string[] | null {
  for (const decorator of node.decorators ?? []) {
    const { name, args } = attributeOf(decorator);
    const simple = lastSegmentOf(name);
    if (simple === attribute || simple === `${attribute}Attribute`) return args;
  }
  return null;
}

export const hasAttribute = (node: Node, attribute: string): boolean => attributeArguments(node, attribute) !== null;

/** Whether a node is an F# type extension (`type T with …`), which declares no type of its own. */
export function isTypeExtension(node: Node): boolean {
  return node.language === 'fsharp' && node.decorators?.includes('extension') === true;
}

/** `alias` is another name of a type, whose kind its own declaration does not say; `other` what declares no type a value has. */
export type TypeKindDeclared = 'record' | 'union' | 'struct' | 'exception' | 'enum' | 'delegate' | 'class' | 'interface' | 'alias' | 'other';

/** The kind of the type `type` declares. A record, a union and a class may each be a struct besides (`isValueType`). */
export function kindOfType(type: Node): TypeKindDeclared {
  if (type.language === 'fsharp' && (isTypeExtension(type) || hasAttribute(type, 'Measure'))) return 'other';
  const marked = (word: string): boolean => type.decorators?.includes(word) === true;
  switch (type.kind) {
    case 'enum': case 'union': case 'interface': return type.kind;
    case 'type_alias': return 'alias';
    case 'class': case 'struct':
      if (marked('delegate')) return 'delegate';
      if (type.language === 'fsharp' && marked('exception')) return 'exception';
      if (type.language === 'fsharp' && marked('record')) return 'record';
      return type.kind === 'struct' || hasAttribute(type, 'Struct') ? 'struct' : 'class';
    default: return 'other';
  }
}

/** Whether the declaration `type` is of a struct or an enum; unknown for another name of a type. */
export function isValueType(type: Node): 'yes' | 'no' | 'unknown' {
  switch (type.kind) {
    case 'struct': case 'enum': return 'yes';
    case 'class': case 'union': return hasAttribute(type, 'Struct') ? 'yes' : 'no';
    case 'interface': return 'no';
    default: return 'unknown';
  }
}

/** What the declaration `type` says of the type; nothing for another name of one. */
export function traitsDeclared(type: Node): TypeTraits {
  const kind = kindOfType(type);
  if (kind === 'alias') return NO_TRAIT_TOLD;
  const value = isValueType(type);
  const isFsharp = type.language === 'fsharp';
  const mayBeNull = !isFsharp || kind === 'delegate' || hasAttribute(type, 'AllowNullLiteral');
  const mayBeInherited = kind === 'interface' ? 'yes' : kind !== 'class' ? 'no' : !isFsharp ? 'unknown' : hasAttribute(type, 'Sealed') ? 'no' : 'yes';
  return {
    isValueType: value, isEnum: type.kind === 'enum' ? 'yes' : 'no', isInterface: type.kind === 'interface' ? 'yes' : 'no', mayBeInherited,
    hasNull: value === 'yes' ? 'no' : value === 'unknown' ? 'unknown' : mayBeNull ? 'yes' : 'no',
  };
}
