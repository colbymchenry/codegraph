import { it, expect } from 'vitest';
import { indexed } from './helpers/mpx-indexed';

it('selects a platform component at both registration and usage, including the Android iOS fallback', async () => {
  const page = `<template><Panel/><Panel/></template>
<script>import {createComponent} from '@mpxjs/core'
import Card from './card'
createComponent({components:{Panel:Card}})</script>`;
  await indexed({
    '.codegraph-mpx.json': JSON.stringify(['ios', 'android', 'wx'].map(mode => ({mode, env:'test', entry:'page.mpx'}))),
    'page.mpx': page,
    'card.ios.tsx': `import {View} from 'react-native'
export default function AppleCard(){return <View/>}`,
    'card.rn.tsx': 'export default () => <Text/>',
  }, async (cg, write, compare) => {
    const kinds = ['component', 'uses'];
    const verify = (scope: number, dst: string, fallback: boolean) => {
      const forward = cg.mpx({ symbol: 'page.mpx#$component', scope, kinds });
      expect(forward.nodes).toContainEqual(expect.objectContaining({ key: dst, kind: 'rn_component', line: 2 }));
      expect(forward.edges!.filter(e => e.kind === 'component')).toMatchObject([{ dst, tag: 'Panel', line: 4, fallback }]);
      const uses = forward.edges!.filter(e => e.kind === 'uses');
      expect(uses).toMatchObject([{ dst, line: 1 }, { dst, line: 1 }]);
      expect(uses[0]!.usage).not.toBe(uses[1]!.usage);
      const reverse = cg.mpx({ symbol: dst, scope, kinds, direction: 'in' });
      expect(reverse.edges).toEqual(expect.arrayContaining(forward.edges!));
      expect(reverse.edges).toHaveLength(3);
    };
    const ios = 'card.ios.tsx#@rn:AppleCard';
    verify(0, ios, false);
    verify(1, ios, true);
    expect(cg.mpx({ symbol: 'page.mpx#$component', scope: 2, kinds }).edges).toEqual([]);
    write('card.android.jsx', `import {Text} from 'react-native'
const DroidCard=()=> <Text/>
export default DroidCard`);
    await cg.sync();
    verify(0, ios, false);
    verify(1, 'card.android.jsx#@rn:DroidCard', false);
    expect(cg.mpx({ symbol: ios, scope: 1 }).candidates).toEqual([]);
    await compare();
    write('card.android.jsx', 'export default function Wrong(){return {v:<Text/>}}');
    await cg.sync();
    expect(cg.mpx({ symbol: 'page.mpx#$component', scope: 1, kinds }).edges).toEqual([]);
    write('card.android.jsx');
    await cg.sync();
    verify(1, ios, true);
    await compare();
  });
}, 30000);

it('requires an explicit registration and an unambiguous exported JSX return', async () => {
  const page = `<template><View><Box/><Hidden/><Other/><Tool/><Dup/></View></template>
<script setup lang="ts">
import * as RN from 'react-native'
import {Card as Box, Hidden, Other, Tool, Dup} from './index'
defineOptions({components:{View:RN.View, Box, Hidden, Tool, Dup}})
</script>`;
  await indexed({
    '.codegraph-mpx.json': '[{"mode":"harmony","env":"test"}]',
    'page.mpx': page,
    'index.ts': "export { Widget as Card, Hidden, Other, Tool } from './ui'; export * from './a'; export * from './b'",
    'ui.tsx': `import React from 'react'
export class Widget extends React.Component {render(){return <View/>}}
function Hidden(){return <Text/>}
export function Other(){return <Text/>}
export function Tool(){[1].map(x => <Text/>);return <Text/> ? 1 : 0}`,
    'a.tsx': 'export function Dup(){return <View/>}',
    'b.jsx': 'export const Dup = () => <View/>',
  }, async (cg, write, compare) => {
    const targets = () => cg.mpx({ symbol: 'page.mpx#$component', kinds: ['uses'] }).edges!.map(e => e.dst).sort();
    expect(targets()).toEqual(['page.mpx#@rn_builtin:View', 'ui.tsx#@rn:Widget']);
    write('index.ts', "export { Widget as Card } from './ui'; export * from './a'");
    await cg.sync();
    expect(targets()).toEqual(['a.tsx#@rn:Dup', 'page.mpx#@rn_builtin:View', 'ui.tsx#@rn:Widget']);
    write('page.mpx', page.replace('Dup}}', 'Dup}, [unknown](){}}'));
    await cg.sync();
    expect(targets()).toEqual([]);
    await compare();
  });
}, 30000);
