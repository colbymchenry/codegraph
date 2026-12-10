<script lang="tsx">
import { defineComponent, ref } from 'vue'
import Icon from './Icon'

export default defineComponent({
  name: 'TortureTsx',
  props: { size: Number },
  setup(props) {
    const open = ref(false)
    const toggle = () => { open.value = !open.value; track('toggle') }
    return () => (
      <div class="tsx" onClick={toggle}>
        <Icon name={iconFor(props.size)} />
        {open.value ? <Panel body={render(1)} /> : null}
      </div>
    )
  },
  methods: {
    refresh() { return reload() },
  },
})
</script>

<template>
  <div><TortureTsx :size="sizeOf(1)" @click="refresh()" /></div>
</template>
