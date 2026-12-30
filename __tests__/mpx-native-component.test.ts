import { expect, it } from 'vitest';
import { analyze } from './helpers/mpx-analysis';

it('selects a platform component at both registration and usage, including the Android iOS fallback', () => {
  const page = `<template><Panel/><Panel/></template>
<script>import {createComponent} from '@mpxjs/core'
import Card from './card'
createComponent({components:{Panel:Card}})</script>`;
  const files = {
    'page.mpx': page,
    'card.ios.tsx': `import {View} from 'react-native'
export default function AppleCard(){return <View/>}`,
    'card.rn.tsx': 'export default () => <Text/>',
  };
  const ios = 'card.ios.tsx#@rn:AppleCard';
  function verify(sources: Record<string, string>, mode: string, dst: string, fallback: boolean) {
    const { bindings, edges } = analyze(sources, { mode });
    expect(bindings.get(dst)).toMatchObject({ kind: 'rn_component', line: 2 });
    const panel = edges.filter(e => e.src === 'page.mpx#$component');
    expect(panel.filter(e => e.kind === 'component')).toMatchObject([{ dst, tag: 'Panel', line: 4, fallback }]);
    const uses = panel.filter(e => e.kind === 'uses');
    expect(uses).toMatchObject([{ dst, line: 1 }, { dst, line: 1 }]);
    expect(uses[0]!.usage).not.toBe(uses[1]!.usage);
  }
  verify(files, 'ios', ios, false);
  verify(files, 'android', ios, true);
  expect(analyze(files, { mode: 'wx' }).edges.filter(e => ['component', 'uses'].includes(e.kind))).toEqual([]);

  const android = { ...files, 'card.android.jsx': `import {Text} from 'react-native'
const DroidCard=()=> <Text/>
export default DroidCard` };
  verify(android, 'ios', ios, false);
  verify(android, 'android', 'card.android.jsx#@rn:DroidCard', false);
  android['card.android.jsx'] = 'export default function Wrong(){return {v:<Text/>}}';
  expect(analyze(android, { mode: 'android' }).edges.filter(e => ['component', 'uses'].includes(e.kind))).toEqual([]);
});

it('requires an explicit registration and an unambiguous exported JSX return', () => {
  const page = `<template><View><Box/><Hidden/><Other/><Tool/><Dup/></View></template>
<script setup lang="ts">
import * as RN from 'react-native'
import {Card as Box, Hidden, Other, Tool, Dup} from './index'
defineOptions({components:{View:RN.View, Box, Hidden, Tool, Dup}})
</script>`;
  const files = {
    'page.mpx': page,
    'index.ts': "export { Widget as Card, Hidden, Other, Tool } from './ui'; export * from './a'; export * from './b'",
    'ui.tsx': `import React from 'react'
export class Widget extends React.Component {render(){return <View/>}}
function Hidden(){return <Text/>}
export function Other(){return <Text/>}
export function Tool(){[1].map(x => <Text/>);return <Text/> ? 1 : 0}`,
    'a.tsx': 'export function Dup(){return <View/>}',
    'b.jsx': 'export const Dup = () => <View/>',
  };
  const targets = () => analyze(files, { mode: 'harmony' }).edges.filter(e => e.kind === 'uses').map(e => e.dst).sort();
  expect(targets()).toEqual(['page.mpx#@rn_builtin:View', 'ui.tsx#@rn:Widget']);
  files['index.ts'] = "export { Widget as Card } from './ui'; export * from './a'";
  expect(targets()).toEqual(['a.tsx#@rn:Dup', 'page.mpx#@rn_builtin:View', 'ui.tsx#@rn:Widget']);
  files['page.mpx'] = page.replace('Dup}}', 'Dup}, [unknown](){}}');
  expect(targets()).toEqual([]);
});
