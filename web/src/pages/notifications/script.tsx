import { type CompletionContext, completeFromList } from '@codemirror/autocomplete'
import { javascript, javascriptLanguage } from '@codemirror/lang-javascript'
import { HighlightStyle, syntaxHighlighting, syntaxTree } from '@codemirror/language'
import { type Diagnostic, linter } from '@codemirror/lint'
import { tags } from '@lezer/highlight'
import { basicSetup, EditorView } from 'codemirror'
import { useEffect, useRef } from 'react'

const properties = {
  source: '来源 ID',
  sourceName: '来源名称',
  credentialId: '凭据 ID',
  time: 'ISO 时间',
  title: '标题',
  content: '正文',
  tags: '标签数组',
  category: '分类',
  level: '通知级别',
  data: '业务数据',
}
const propertiesList = Object.entries(properties).map(([label, detail]) => ({
  label,
  detail,
  type: 'property',
}))
const complete = completeFromList(propertiesList)
const extensions = [
  basicSetup,
  javascript(),
  EditorView.lineWrapping,
  EditorView.contentAttributes.of({ 'aria-label': '路由脚本' }),
  javascriptLanguage.data.of({
    autocomplete: (context: CompletionContext) => {
      const fragment = context.matchBefore(/event\.\w*/)
      if (fragment)
        return {
          from: fragment.from + 6,
          options: propertiesList,
        }
      return context.explicit ? complete(context) : null
    },
  }),
  linter((view) => {
    const diagnostics: Diagnostic[] = []
    syntaxTree(view.state).iterate({
      enter(node) {
        if (node.type.isError)
          diagnostics.push({
            from: node.from,
            to: node.to,
            severity: 'error',
            message: '请检查此处的 JavaScript 语法',
          })
      },
    })
    return diagnostics
  }),
  syntaxHighlighting(
    HighlightStyle.define([
      { tag: tags.keyword, color: 'var(--accent-soft-fg)' },
      { tag: tags.string, color: 'var(--success)' },
      { tag: [tags.number, tags.bool], color: 'var(--info)' },
      { tag: tags.comment, color: 'var(--fg-2)' },
      { tag: tags.propertyName, color: 'var(--fg)' },
    ]),
  ),
  EditorView.theme({
    '&': { color: 'var(--fg)', backgroundColor: 'var(--surface)' },
    '&.cm-focused': { outline: 'none' },
    '.cm-scroller': {
      fontFamily: 'var(--font-mono)',
      fontSize: '13px',
      minHeight: '190px',
      maxHeight: '410px',
    },
    '.cm-gutters,.cm-tooltip': {
      backgroundColor: 'var(--surface-2)',
      color: 'var(--fg-2)',
      borderColor: 'var(--border)',
    },
    '.cm-activeLine,.cm-activeLineGutter': { backgroundColor: 'var(--accent-soft)' },
    '.cm-content': { caretColor: 'var(--fg)' },
    '.cm-cursor': { borderLeftColor: 'var(--fg)' },
    '.cm-tooltip-autocomplete ul li[aria-selected]': {
      backgroundColor: 'var(--accent)',
      color: 'var(--accent-fg)',
    },
  }),
]
export default function Script({
  initial,
  onChange,
}: {
  initial: string
  onChange: (value: string) => void
}) {
  const host = useRef<HTMLDivElement>(null)
  const source = useRef(initial)
  const listener = useRef(onChange)
  listener.current = onChange
  useEffect(() => {
    const editor = new EditorView({
      parent: host.current ?? undefined,
      doc: source.current,
      extensions: [
        extensions,
        EditorView.updateListener.of((update) => {
          if (update.docChanged) listener.current(update.state.doc.toString())
        }),
      ],
    })
    return () => editor.destroy()
  }, [])
  return (
    <div ref={host} className="overflow-hidden rounded-xl border border-border focus-within:border-accent" />
  )
}
