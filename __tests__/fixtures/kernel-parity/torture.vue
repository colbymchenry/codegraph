<template>
  <div class="root" :class="{ active: isActive(item) }" @click="save(form)">
    <!-- <Hidden @click="notACall()" /> {{ commented() }} -->
    <my-header :title="title(1)" v-on:refresh="reload" />
    <MyFooter v-if="show(a) && !hide()" />
    <keep-alive><router-view :key="routeKey($route)" /></keep-alive>
    <Transition name="fade"><span>{{ format(price) | currency }}</span></Transition>
    <ul>
      <li v-for="(row, i) in rows(page)" :key="row.id" @click="select(row, i)">
        {{ row.label() }} {{ i.toString() }} {{ outer(row) }}
      </li>
    </ul>
    <template #item="{ entry, index }">
      <span @click="pick(entry)">{{ entry.name() }} {{ helper.fmt(index) }}</span>
    </template>
    <table-cell v-slot:default="scope">{{ scope.row.value() }} {{ cellText(scope) }}</table-cell>
    <pre v-pre>{{ raw(1) }}</pre>
    <p>{{ `${tpl(1)} and ${nested(`${deep()}`)}` }}</p>
    <p>{{ list.map(x => conv(x)).filter(function (y) { return keep(y) }) }}</p>
    <p :style="{ color: pickColor(), fn() { return no() } }">{{ a?.b?.(c) }} {{ new Date(stamp()) }}</p>
    <p>{{ Math.max(1, 2) }} {{ JSON.stringify(obj) }} {{ console.log(x) }} {{ /re(g)/.test(s) ? yes() : no2() }}</p>
    <input v-model="query" @keyup.enter="search(query)" @input="e => onInput(e)" />
    <component :is="dynamic(1)" /><slot name="x" :v="slotted()" />
    <Comp-Name/><a-b-/><x--y/>
  </div>
</template>

<script>
import api from './api'
const helper = require('./helper')

export default {
  name: 'Torture',
  components: { MyFooter },
  props: { item: Object },
  data() {
    return { form: build(), rows: [] }
  },
  computed: {
    title() { return label(this.item) },
    total: { get() { return sum(this.rows) }, set(v) { assign(v) } },
    plain: 'notAFunction',
    'quoted-key'() { return quoted() },
  },
  watch: {
    item: { handler(v) { reloadFor(v) }, deep: true },
    'rows.length'(n) { counted(n) },
    query: 'search',
  },
  created() {
    this.reload()
    api.load()
  },
  mounted: function () {
    attach(this.$el)
  },
  beforeDestroy: () => detach(),
  methods: {
    save(form) { api.save(form); this.$emit('saved') },
    async reload() { await fetchAll() },
    isActive(item) { return check(item) },
    select(row, i) {
      log(row,
        i)
    },
    format,
    search: debounce(function (q) { find(q) }, 300),
    *gen() { yield step() },
    [computedName]() { dynamicKey() },
    ...mapActions(['a', 'b']),
  },
}

function format(v) { return fmt(v) }
</script>

<style scoped>
.root { color: red; }
.my-component { --x: <Fake />; }
</style>
