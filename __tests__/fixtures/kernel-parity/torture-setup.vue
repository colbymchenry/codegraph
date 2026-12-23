<script lang="ts">
export default defineComponent({
  name: 'TortureSetup',
  inheritAttrs: false,
  methods: {
    viaOptions(x: number) { return twice(x) },
  },
})
</script>

<script setup lang="ts">
import { ref, computed } from 'vue'
import Child from './Child.vue'
import { useStore } from '@/stores/main'

const props = defineProps<{ id: string; items: Array<{ name: string }> }>()
const emit = defineEmits<{ (e: 'change', v: string): void }>()
const store = useStore()
const count = ref(0)
const doubled = computed(() => count.value * 2)

function increment(by = 1): void {
  count.value += by
  emit('change', String(count.value))
  store.track(by)
}

const onSave = async (): Promise<void> => {
  await store.save(props.id)
}
</script>

<template>
  <section>
    <Child :value="doubled" @update="increment(2)" />
    <button @click="onSave()">{{ t('save') }}</button>
    <child-item v-for="item in props.items" :key="item.name" :label="label(item)" />
    <p v-if="store.ready()">{{ count }} {{ viaOptions(1) }} {{ increment }}</p>
    <template v-slot:footer="{ close }"><button @click="close()">x</button></template>
    <Teleport to="body"><Suspense><AsyncThing :x="load()" /></Suspense></Teleport>
  </section>
</template>

<style lang="scss">
section { > p { margin: 0 } }
</style>
