<script>
  import { onMount } from 'svelte';
  import Child from './Child.svelte';

  export let name = 'world';
  let items = [];
  const config = loadConfig();
  const util = require('./util.js');
  const pkg = require('lodash');

  function greet(who) {
    return 'Hello ' + who;
  }

  onMount(async () => {
    items = await fetchItems(name, config);
  });

  export const x = 1, y = compute(x);
  $: doubled = double(items.length);
</script>

<script context="module">
  export function load({ params }) {
    return { id: params.id };
  }
  export const prerender = settings().prerender;
</script>

<h1>Hello {greet(name)}!</h1>
<Child {items} on:select={(e) => pick(e.detail)} />
{#await promise then value}<span>{show(value)}</span>{/await}
<script module>
  export const fromSvelte5 = make();
</script>{tail()}
