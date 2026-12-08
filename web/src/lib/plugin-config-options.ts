import type { SchemaOptionsResolver } from '@asabot/panel-ui'
import { useQuery } from '@tanstack/react-query'
import { api } from './api.ts'
import { useTargetConfigOptions } from './target-options.ts'
import type { PluginStateName } from './types.ts'

const labels: Record<PluginStateName, string> = {
  active: '',
  loading: '（加载中）',
  disabled: '（已停用）',
  failed: '（加载失败）',
}

export function usePluginConfigOptions(emptyLabel?: string): SchemaOptionsResolver {
  const catalog = useQuery({
    queryKey: ['pluginCatalog'],
    queryFn: ({ signal }) => api.pluginCatalog(signal),
  })
  return (source) => {
    if (source.source !== 'plugins') return { state: 'loading' }
    const { consumes } = source
    if (!catalog.data)
      return catalog.error && !catalog.isFetching
        ? { state: 'error', retry: () => void catalog.refetch() }
        : { state: 'loading' }
    return {
      state: 'ready',
      emptyLabel,
      options: catalog.data
        .filter((plugin) => consumes === undefined || plugin.inject.some(({ name }) => name === consumes))
        .sort((a, b) => a.name.localeCompare(b.name))
        .map(({ name, state }) => ({ value: name, label: `${name}${labels[state]}` })),
    }
  }
}

/** 插件配置表单的组合选项来源：插件依赖和会话目标。 */
export function useSchemaOptions(emptyLabel?: string): SchemaOptionsResolver {
  const plugins = usePluginConfigOptions(emptyLabel)
  const targets = useTargetConfigOptions()
  return (source) => (source.source === 'targets' ? targets(source) : plugins(source))
}
