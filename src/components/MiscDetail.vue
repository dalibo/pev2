<script lang="ts" setup>
import _ from "lodash"
import { onBeforeMount, reactive, ref } from "vue"

import { Property } from "@/enums"
import { formatProp } from "@/filters"
import type { Node } from "@/interfaces"
import { shouldShowProp } from "@/services/help-service"
const nodeProps = ref<
  {
    key: string
    value: unknown
  }[]
>()

interface Props {
  node: Node
  omitProperty?: Property
}
const props = defineProps<Props>()

const node = reactive<Node>(props.node)

onBeforeMount(() => {
  calculateProps()
})

// create an array of node propeties so that they can be displayed in the view
function calculateProps() {
  nodeProps.value = _.chain(node)
    .omit(Property.PLANS)
    .omit(Property.WORKERS)
    .map((value, key) => {
      return { key, value }
    })
    .value()
}
</script>
<template>
  <table class="table table-sm prop-list mb-0">
    <template v-for="(prop, key) in nodeProps" :key="key">
      <tr
        v-if="prop.key !== omitProperty && shouldShowProp(prop.key, prop.value)"
      >
        <td width="40%">{{ prop.key }}</td>
        <td v-html="formatProp(prop.key, prop.value)"></td>
      </tr>
    </template>
  </table>

  <div class="text-body-tertiary text-end">
    <em>* Calculated value</em>
  </div>
</template>
