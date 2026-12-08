<script context="module" lang="ts">
  import { writable } from 'svelte/store';
  import type { Item } from './types';

  export const shared = writable(0);

  export function preload(id: string): Promise<Item> {
    return fetchItem(id);
  }

  const helper = require('./helper');
  import legacy = require('./legacy');
</script>

<script lang="ts" generics="T extends Record<string, unknown>">
  import Button from './Button.svelte';
  import { cn, format } from '$lib/utils';
  import * as api from '../api';

  interface Props {
    title: string;
    items?: Item[];
  }

  let { title, items = [] }: Props = $props();
  let count = $state(0);
  const doubled = $derived(count * 2);
  // A top-level value's initializer runs per instance: its call is the component's.
  const label = format(title);
  let total = items.reduce((a, b) => a + b.size, 0);

  class Store {
    value = 0;
    bump(): void {
      this.value = clamp(this.value + 1);
    }
  }
  const store = new Store();

  function increment(step: number = 1) {
    count += step;
    api.track('increment', { count });
  }

  async function load() {
    const res = await fetch(`/api/items?title=${encodeURIComponent(title)}`);
    return res.json();
  }

  $effect(() => {
    console.log(count, total);
  });
  $inspect(count);
  const emoji = '😀 ok 𝒳';
</script>

<svelte:head>
  <script src="https://example.com/x.js" />
  <script type="application/ld+json">{"@context": "https://schema.org", "name": "x"}</script>
</svelte:head>

<!-- <script>notAScript()</script> {commented()} -->
<div class={cn('base', count > 0 && 'active')} title="😀 {format(title)}">
  <h1>{title} {doubled}</h1>
  {#if items.length > 0}
    {#each items as item (item.id)}
      <Item data={item} on:click={() => select(item)} />
    {/each}
  {:else}
    <Empty />
  {/if}
  {@html `<script type="application/ld+json">${JSON.stringify({ a: 1 })}</script>`}
  <iframe srcdoc="<script>inside()</script>" title="t"></iframe>
  <Button onclick={increment}>{$state(1)} {cn(a.b(c))} {store.bump()}</Button>
  <Nested.Child value={load()} />
  𝒳 {format(title)} <Wrapper>{helperCall()}</Wrapper>
</div>
<p>{label}</p><Footer year={new Date().getFullYear()} />

<style>
  .active { color: red; }
  div > :global(.x) { margin: 0; }
</style>
<Trailing />{afterStyle()}
