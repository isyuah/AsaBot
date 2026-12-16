import { Button, Dialog, Field, Input, Sheet, Switch } from '@asabot/panel-ui'
import { FlaskConical } from 'lucide-react'
import { useState } from 'react'
import { type CenterView, collections, type Draft, type RoutingConfig, upsert } from './model.ts'
import { Simulator } from './preview.tsx'
import { SourceFields, Targets, TemplateFields } from './resources.tsx'
import { RuleFields } from './rule.tsx'

export function Editor({
  view,
  initial,
  save,
  close,
  error,
  saving,
}: {
  view: CenterView
  initial: Draft
  save: (config: RoutingConfig) => void
  close: () => void
  error?: Error | null
  saving: boolean
}) {
  const [form, setForm] = useState(initial)
  const [testing, setTesting] = useState(false)
  const [discard, setDiscard] = useState(false)
  const { item, section } = form
  const exists = view.config[section].some((row) => row.id === item.id)
  const changed = JSON.stringify(initial) !== JSON.stringify(form)
  const cancel = () => {
    if (!saving) {
      if (changed) setDiscard(true)
      else close()
    }
  }
  function changeFields(values: { name: string } | { enabled: boolean }) {
    setForm({ ...form, item: { ...item, ...values } } as Draft)
  }
  function config() {
    if (form.section === 'rules' && form.item.action === 'ignore')
      return upsert(view.config, {
        section: 'rules',
        item: {
          ...form.item,
          targets: [],
          groups: [],
          template: undefined,
          script: undefined,
          policy: undefined,
        },
      })
    return upsert(view.config, form)
  }
  const ready = !!item.name.trim() && (!exists || changed)
  return (
    <Sheet
      open
      onOpenChange={cancel}
      title={(exists ? '编辑' : '新建') + collections[section]}
      className="w-[min(640px,calc(100vw-1rem))]"
    >
      <div className="flex h-full flex-col text-sm">
        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-4 sm:p-6">
          <div className="flex items-end gap-4">
            <Field className="min-w-0 flex-1" label="名称" required htmlFor="notice-name">
              <Input
                id="notice-name"
                value={item.name}
                maxLength={80}
                onChange={(e) => changeFields({ name: e.target.value })}
                placeholder={
                  {
                    sources: '如 服务器监控',
                    rules: '如 紧急告警',
                    groups: '如 运维团队',
                    templates: '如 故障提醒',
                  }[section]
                }
              />
            </Field>
            {(form.section === 'sources' || form.section === 'rules') && (
              <div className="flex h-9 items-center gap-2 text-[13px]">
                <label htmlFor="notice-enabled">启用</label>
                <Switch
                  id="notice-enabled"
                  checked={form.item.enabled}
                  onCheckedChange={(enabled) => changeFields({ enabled })}
                />
              </div>
            )}
          </div>
          {form.section === 'sources' && (
            <SourceFields
              item={form.item}
              view={view}
              patch={(data) => setForm({ ...form, item: { ...form.item, ...data } })}
            />
          )}
          {form.section === 'groups' && (
            <Targets
              value={form.item.targets}
              onChange={(targets) => setForm({ ...form, item: { ...form.item, targets } })}
            />
          )}
          {form.section === 'rules' && (
            <RuleFields
              item={form.item}
              view={view}
              patch={(data) => setForm({ ...form, item: { ...form.item, ...data } })}
            />
          )}
          {form.section === 'templates' && (
            <TemplateFields
              item={form.item}
              patch={(data) => setForm({ ...form, item: { ...form.item, ...data } })}
            />
          )}
        </div>
        <div className="border-t border-border p-4 sm:px-6">
          {error && (
            <p className="mb-3 text-[13px] wrap-anywhere text-danger" role="alert">
              {error.message}
            </p>
          )}
          <div className="flex items-center justify-end gap-2">
            {section !== 'groups' && (
              <Button
                variant="ghost"
                className="mr-auto"
                onClick={() => setTesting(true)}
                disabled={!item.name.trim() || saving}
              >
                <FlaskConical className="size-4" />
                {section === 'templates' ? '预览模板' : '测试草稿'}
              </Button>
            )}
            <Button onClick={cancel} disabled={saving}>
              取消
            </Button>
            <Button variant="primary" loading={saving} disabled={!ready} onClick={() => save(config())}>
              保存
            </Button>
          </div>
        </div>
      </div>
      {testing && (
        <Simulator
          view={{ ...view, config: config() }}
          draft
          templateId={section === 'templates' ? item.id : undefined}
          initial={section === 'sources' ? item.id : undefined}
          close={() => setTesting(false)}
          inspect={() => setTesting(false)}
        />
      )}
      <Dialog
        open={discard}
        onOpenChange={setDiscard}
        title="放弃未保存的修改？"
        footer={
          <>
            <Button onClick={() => setDiscard(false)}>继续编辑</Button>
            <Button variant="danger" onClick={close}>
              放弃修改
            </Button>
          </>
        }
      />
    </Sheet>
  )
}
