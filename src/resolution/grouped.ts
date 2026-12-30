/** The items of `pairs` by the key each comes with, in their order. */
export function grouped<Key, Item>(pairs: Iterable<readonly [Key, Item]>): Map<Key, Item[]> {
  const groups = new Map<Key, Item[]>();
  for (const [key, item] of pairs) {
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

/** `items` by what `keyOf` says of each, in their order; one it says nothing of is left out. */
export function groupedBy<Item, Key>(items: Iterable<Item>, keyOf: (item: Item) => Key | null | undefined): Map<Key, Item[]> {
  return grouped([...items].flatMap((item): Array<[Key, Item]> => {
    const key = keyOf(item);
    return key === null || key === undefined ? [] : [[key, item]];
  }));
}
