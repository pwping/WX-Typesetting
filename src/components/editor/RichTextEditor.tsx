import { useEditor, EditorContent } from '@tiptap/react'
import StarterKit from '@tiptap/starter-kit'
import Underline from '@tiptap/extension-underline'
import Link from '@tiptap/extension-link'
import Image from '@tiptap/extension-image'
import Placeholder from '@tiptap/extension-placeholder'
import TextAlign from '@tiptap/extension-text-align'
import Highlight from '@tiptap/extension-highlight'
import { TextStyle, FontSize } from '@tiptap/extension-text-style'
import { useEditorStore } from '../../store/useEditorStore'
import { Toolbar } from './Toolbar'
import { ImageUpload } from './ImageUploadExtension'
import { useEffect, useRef } from 'react'
import { NodeSelection } from '@tiptap/pm/state'

function stripImageUploadPlaceholders(html: string): string {
  return html.replace(/<div[^>]*\bdata-upload-id="[^"]*"[^>]*>(?:[\s\S]*?<\/div>)?/gi, '')
}

export function RichTextEditor() {
  const richTextHtml = useEditorStore((s) => s.richTextHtml)
  const setRichTextHtml = useEditorStore((s) => s.setRichTextHtml)
  const aiContentTrigger = useEditorStore((s) => s.aiContentTrigger)
  const clearEditorTrigger = useEditorStore((s) => s.clearEditorTrigger)
  const scrollRef = useRef<HTMLDivElement>(null)

  const editor = useEditor({
    extensions: [
      StarterKit.configure({
        heading: { levels: [1, 2, 3] },
      }),
      Underline,
      TextStyle,
      FontSize,
      Link.configure({
        openOnClick: false,
        HTMLAttributes: { class: 'text-app-accent underline' },
      }),
      Image.configure({ inline: false }),
      Placeholder.configure({
        placeholder: '开始输入你的公众号文章内容...',
      }),
      TextAlign.configure({ types: ['heading', 'paragraph'] }),
      Highlight,
      ImageUpload,
    ],
    // 用持久化的内容初始化，并清理可能残留的临时上传占位节点
    content: stripImageUploadPlaceholders(richTextHtml || ''),
    onUpdate: ({ editor }) => {
      // 空文档（仅剩空段落 <p></p> / placeholder）归一化为 ''，避免清空后残留 <p></p>
      if (editor.isEmpty) {
        setRichTextHtml('')
        return
      }
      const cleaned = stripImageUploadPlaceholders(editor.getHTML())
      setRichTextHtml(cleaned === '<p></p>' ? '' : cleaned)
    },
    editorProps: {
      attributes: {
        class: 'prose prose-sm max-w-none',
      },
      handleClick(view, _pos, event) {
        // Tiptap 3 的 image 节点不是 atom，ProseMirror 单击不会自动选中
        // 这里在点击图片时手动创建 NodeSelection，让选中高亮生效
        const target = event.target as HTMLElement | null
        if (target instanceof HTMLImageElement) {
          const coords = view.posAtCoords({ left: event.clientX, top: event.clientY })
          if (coords && coords.inside > -1) {
            const node = view.state.doc.nodeAt(coords.inside)
            if (node?.type.name === 'image') {
              view.dispatch(
                view.state.tr.setSelection(NodeSelection.create(view.state.doc, coords.inside)).scrollIntoView(),
              )
              return true
            }
          }
        }
        return false
      },
    },
  })

  // 监听从外部（AI 生成/左侧面板）注入的内容 + 自动滚动到底部
  useEffect(() => {
    if (aiContentTrigger && editor) {
      const html = aiContentTrigger.replace(/^__ai_\d+__/, '')
      editor.commands.setContent(html)
      // 内容更新后，将滚动容器滚到底部，让用户实时看到最新生成的内容
      requestAnimationFrame(() => {
        if (scrollRef.current) {
          scrollRef.current.scrollTop = scrollRef.current.scrollHeight
        }
      })
    }
  }, [aiContentTrigger, editor])

  // 监听清空触发器，清空编辑器内容
  useEffect(() => {
    if (clearEditorTrigger > 0 && editor) {
      editor.commands.setContent('')
    }
  }, [clearEditorTrigger, editor])

  if (!editor) return null

  return (
    <div className="flex h-full flex-col">
      <Toolbar editor={editor} />
      <div ref={scrollRef} className="flex-1 overflow-y-auto">
        <EditorContent editor={editor} className="h-full" />
      </div>
    </div>
  )
}
