import { useEditorStore } from "../../store/useEditorStore"
import { useSettingsStore } from "../../store/useSettingsStore"
import { useThemeStore } from "../../store/useThemeStore"
import { loadThemeComponentLibrary, loadCommonComponents, loadSkillInstructions } from "../../lib/themes/builtin"
import { streamChat } from "../../lib/llm/client"
import { buildTypesetPrompt } from "../../lib/llm/promptBuilder"
import { validateHtml } from "../../lib/validation/htmlValidator"
import { useHistoryStore } from "../../store/useHistoryStore"
import { uploadImage } from "../../lib/storage/imgUpload"
import { getSecret } from "../../lib/storage/crypto"
import { ImgbbPrompt } from "../editor/ImgbbPrompt"
import { useEffect, useRef, useState, useCallback } from "react"

/** 计算 textarea 中指定字符位置的光标坐标（镜像 div 技术，模拟换行与内边距） */
function getCaretCoordinates(textarea: HTMLTextAreaElement, position: number): { top: number; left: number } {
  const div = document.createElement("div")
  const style = div.style
  const computed = window.getComputedStyle(textarea)
  const copyProps = [
    "fontFamily", "fontSize", "fontWeight", "fontStyle", "fontVariant", "letterSpacing",
    "wordSpacing", "lineHeight", "textIndent", "textTransform", "tabSize", "textAlign",
    "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
    "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth",
  ]
  for (const prop of copyProps) {
    ;(style as unknown as Record<string, string>)[prop] = (computed as unknown as Record<string, string>)[prop]
  }
  style.position = "absolute"
  style.visibility = "hidden"
  style.whiteSpace = "pre-wrap"
  style.wordWrap = "break-word"
  style.width = textarea.clientWidth + "px"
  style.overflow = "hidden"
  style.boxSizing = computed.boxSizing

  div.appendChild(document.createTextNode(textarea.value.slice(0, position)))
  const marker = document.createElement("span")
  marker.textContent = textarea.value.slice(position) || " "
  div.appendChild(marker)

  document.body.appendChild(div)
  const top = marker.offsetTop - (parseInt(computed.borderTopWidth || "0", 10) || 0)
  const left = marker.offsetLeft - (parseInt(computed.borderLeftWidth || "0", 10) || 0)
  document.body.removeChild(div)
  return { top, left }
}

export function MiddlePanel() {
  const markdown = useEditorStore((s) => s.markdown)
  const setMarkdown = useEditorStore((s) => s.setMarkdown)
  const richTextHtml = useEditorStore((s) => s.richTextHtml)
  const generatedHtml = useEditorStore((s) => s.generatedHtml)
  const setGeneratedHtml = useEditorStore((s) => s.setGeneratedHtml)
  const setStreamStatus = useEditorStore((s) => s.setStreamStatus)
  const setValidationResult = useEditorStore((s) => s.setValidationResult)
  const setClearConfirmOpen = useEditorStore((s) => s.setClearConfirmOpen)
  const streamStatus = useEditorStore((s) => s.streamStatus)
  const streamProgress = useEditorStore((s) => s.streamProgress)
  const leftPanelOpen = useEditorStore((s) => s.leftPanelOpen)

  const selectedThemeId = useThemeStore((s) => s.selectedThemeId)
  const getAllThemes = useThemeStore((s) => s.getAllThemes)
  const getApiKeyConfig = useSettingsStore((s) => s.getApiKeyConfig)
  const [dotCount, setDotCount] = useState(0)
  const [toolbarExpanded, setToolbarExpanded] = useState(() => {
    try {
      const saved = localStorage.getItem("wxtypesetting:mdToolbarExpanded")
      return saved === null ? false : saved === "1"
    } catch {
      return true
    }
  })
  const [mdUploading, setMdUploading] = useState(false)
  const [mdSpinnerPos, setMdSpinnerPos] = useState<{ top: number; left: number } | null>(null)
  const [showMdImgbbPrompt, setShowMdImgbbPrompt] = useState(false)
  const mdTextareaRef = useRef<HTMLTextAreaElement>(null)
  const mdSpinnerBaseRef = useRef<{ top: number; left: number } | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const markdownHistory = useRef<string[]>([markdown])
  const historyIdx = useRef(0)
  const isUndoingRef = useRef(false)

  // 撤销历史
  const prevMarkdown = useRef(markdown)
  useEffect(() => {
    if (isUndoingRef.current) {
      isUndoingRef.current = false
      prevMarkdown.current = markdown
      return
    }
    if (markdown !== prevMarkdown.current) {
      const hist = markdownHistory.current
      const idx = historyIdx.current
      if (idx < hist.length - 1) {
        hist.length = idx + 1
      }
      hist.push(markdown)
      if (hist.length > 50) hist.shift()
      historyIdx.current = hist.length - 1
      prevMarkdown.current = markdown
    }
  }, [markdown])

  const handleUndo = () => {
    const idx = historyIdx.current
    if (idx <= 0) return
    historyIdx.current = idx - 1
    isUndoingRef.current = true
    setMarkdown(markdownHistory.current[idx - 1])
  }

  // 渲染中动画点点
  useEffect(() => {
    if (streamStatus !== "streaming") { setDotCount(0); return }
    const timer = setInterval(() => setDotCount((n) => (n + 1) % 4), 500)
    return () => clearInterval(timer)
  }, [streamStatus])

  useEffect(() => {
    try {
      localStorage.setItem("wxtypesetting:mdToolbarExpanded", toolbarExpanded ? "1" : "0")
    } catch {
      // ignore
    }
  }, [toolbarExpanded])

  const handleRedo = () => {
    const hist = markdownHistory.current
    const idx = historyIdx.current
    if (idx >= hist.length - 1) return
    historyIdx.current = idx + 1
    isUndoingRef.current = true
    setMarkdown(hist[idx + 1])
  }

  const handleTypeset = async () => {
    try {
      if (!markdown.trim()) return

      const config = getApiKeyConfig()
      if (!config) {
        useSettingsStore.getState().setShowApiKeyDialog(true)
        return
      }

      const allThemes = getAllThemes()
      if (!Array.isArray(allThemes) || allThemes.length === 0) {
        setStreamStatus("error", "主题列表为空，请刷新页面后重试")
        return
      }

      const theme = allThemes.find((t) => t && t.id === selectedThemeId)
      if (!theme || typeof theme.name !== "string") {
        setStreamStatus("error", `未找到选中主题 (id: ${selectedThemeId})，请刷新后重试`)
        return
      }

      setStreamStatus("streaming", "加载主题组件库...")
      setValidationResult(null)
      setGeneratedHtml("")

      let themeLib: string
      if (!theme.isBuiltin && "componentLibrary" in theme && typeof theme.componentLibrary === "string" && theme.componentLibrary) {
        themeLib = theme.componentLibrary
      } else {
        themeLib = await loadThemeComponentLibrary(theme.componentFile)
      }

      const [commonLib, skillCore] = await Promise.all([
        loadCommonComponents(),
        loadSkillInstructions(),
      ])

      setStreamStatus("streaming", "构建提示词...")

      const { messages } = await buildTypesetPrompt(
        markdown,
        theme,
        themeLib,
        commonLib,
        skillCore,
      )

      setStreamStatus("streaming", "渲染中，点击可中断渲染")

      const controller = new AbortController()
      abortRef.current = controller

      let fullHtml = ""
      await streamChat(
        config,
        messages as Parameters<typeof streamChat>[1],
        {
          onToken: (token) => {
            fullHtml += token
            setStreamStatus("streaming", "渲染中，点击可中断渲染")
            setGeneratedHtml(fullHtml)
          },
          onDone: (finalHtml, finishReason) => {
            const cleanHtml = ensureTrailingLineBreak(
              ensureSpanLeaf(
                removeUnsupportedWechatCss(
                  fixHalfWidthPunctuation(
                    replaceDatePlaceholders(
                      stripOpeningChitchat(
                        extractHtml(replaceDivWithSection(finalHtml)),
                      ),
                    ),
                  ),
                ),
              ),
            )
            setGeneratedHtml(cleanHtml)

            const result = validateHtml(cleanHtml)
            setValidationResult(result)

            // 自动保存到排版历史
            if (result.passed) {
              useHistoryStore.getState().addRecord({
                title: markdown.split('\n').find(l => l.trim().startsWith('# '))?.replace(/# /, '').trim() || markdown.slice(0, 40).trim() || '无标题',
                html: cleanHtml,
                themeId: selectedThemeId,
                themeName: theme.name,
                themeColor: theme.color,
              })
            }

            if (finishReason === "length") {
              setStreamStatus(
                "error",
                "内容被模型截断（达到 max_tokens 上限）。建议：1) 缩短文章；2) 换用输出上限更高的模型；3) 分段排版",
              )
            } else if (result.errors.length > 0) {
              setStreamStatus("error", `校验失败: ${result.errors[0].message}`)
            } else {
              setStreamStatus("done", `完成 · ${result.spanLeafCount} span leaf · ${result.errors.length} ERROR · ${result.warnings.length} WARNING`)
            }
          },
          onError: (err) => {
            if (err.message.startsWith('余额不足:')) {
              const providerName = err.message.split(':')[1]
              useSettingsStore.getState().setShowBalanceAlert(true, providerName)
            } else if (err.message.startsWith('密钥无效:')) {
              const providerName = err.message.split(':')[1]
              useSettingsStore.getState().setShowBalanceAlert(true, `密钥无效:${providerName}`)
            }
            setStreamStatus("error", err.message)
          },
        },
        controller.signal,
      )
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      setStreamStatus("error", `排版失败: ${msg}`)
    }
  }

  const handleStop = () => {
    abortRef.current?.abort()
    setStreamStatus("idle", "")
  }

  const handleMdUpload = useCallback((file: File) => {
    const ta = mdTextareaRef.current
    if (ta) {
      const pos = getCaretCoordinates(ta, ta.selectionStart)
      mdSpinnerBaseRef.current = { top: pos.top, left: pos.left }
      setMdSpinnerPos({ top: pos.top - ta.scrollTop, left: pos.left - ta.scrollLeft })
    }
    setMdUploading(true)
    uploadImage(
      file,
      (url) => {
        // 读取最新 markdown 内容，避免上传期间用户输入被旧闭包覆盖
        const currentTa = mdTextareaRef.current
        if (!currentTa) return
        const savedScroll = currentTa.scrollTop
        const text = useEditorStore.getState().markdown
        const start = Math.min(currentTa.selectionStart, text.length)
        const before = text.substring(0, start)
        const after = text.substring(start)
        const imgMd = `\n![](${url})\n`
        const newText = before + imgMd + after
        const cursorPos = start + imgMd.length
        setMarkdown(newText)
        setTimeout(() => {
          currentTa.focus()
          currentTa.setSelectionRange(cursorPos, cursorPos)
          currentTa.scrollTop = savedScroll
        }, 0)
      },
      (msg) => { alert(msg) },
    ).finally(() => {
      setMdUploading(false)
      setMdSpinnerPos(null)
      mdSpinnerBaseRef.current = null
    })
  }, [setMarkdown])

  const insertMarkdown = useCallback((syntax: string, sampleText: string) => {
    const ta = mdTextareaRef.current
    if (!ta) return
    const start = ta.selectionStart
    const end = ta.selectionEnd
    const text = markdown
    const before = text.substring(0, start)
    const after = text.substring(end)
    const selected = text.substring(start, end)
    const insert = selected || sampleText
    let newText = text
    let cursorPos = start

    switch (syntax) {
      case "#": newText = before + "# " + insert + "\n\n" + after; cursorPos = start + 2; break
      case "##": newText = before + "## " + insert + "\n\n" + after; cursorPos = start + 3; break
      case "###": newText = before + "### " + insert + "\n\n" + after; cursorPos = start + 4; break
      case "**": newText = before + "**" + insert + "**" + after; cursorPos = start + 2 + insert.length + 2; break
      case "*": newText = before + "*" + insert + "*" + after; cursorPos = start + 1 + insert.length + 1; break
      case "==": newText = before + "==" + insert + "==" + after; cursorPos = start + 2 + insert.length + 2; break
      case "<u>": newText = before + "<u>" + insert + "</u>" + after; cursorPos = start + 3 + insert.length + 4; break
      case ">": newText = before + "> " + insert.replaceAll("\n", "\n> ") + "\n\n" + after; cursorPos = start + 2; break
      case "-": newText = before + "- " + insert.replaceAll("\n", "\n- ") + "\n\n" + after; cursorPos = start + 2; break
      case "1.": {
        const numbered = insert.split("\n").map((line, i) => `${i + 1}. ${line}`).join("\n")
        newText = before + numbered + "\n\n" + after
        cursorPos = start + 3
        break
      }
      case "LINK": newText = before + "[" + insert + "](url)" + after; cursorPos = start + 1 + insert.length + 6; break
      case "IMG": newText = before + "![" + insert + "](url)" + after; cursorPos = start + 2 + insert.length + 6; break
      case "</>": {
        const code = insert || "code"
        newText = before + "```\n" + code + "\n```\n\n" + after
        cursorPos = start + 4
        break
      }
      case "---": newText = before + "\n---\n\n" + after; cursorPos = start + 5; break
      case "~~": newText = before + "~~" + insert + "~~" + after; cursorPos = start + 2 + insert.length + 2; break
      case "`": newText = before + "`" + insert + "`" + after; cursorPos = start + 1 + insert.length + 1; break
      case "[]": newText = before + "- [ ] " + insert + "\n" + after; cursorPos = start + 6; break
      case "<small>": newText = before + "<small>" + insert + "</small>" + after; cursorPos = start + 7 + insert.length + 8; break
    }
    const savedScroll = ta.scrollTop
    setMarkdown(newText)
    setTimeout(() => { ta.focus(); ta.setSelectionRange(cursorPos, cursorPos); ta.scrollTop = savedScroll }, 0)
  }, [markdown, setMarkdown])

  return (
    <div className={`flex ${leftPanelOpen ? "w-[35%]" : "flex-1"} min-w-[260px] flex-col overflow-hidden rounded-xl border border-app-border bg-app-surface shadow-sm`}>
      <div className="flex h-12 items-center justify-between border-b border-app-border px-4">
        <span className="flex items-center gap-1.5 truncate text-xs font-semibold text-app-text">
          <span className="h-3.5 w-0.5 rounded-full bg-app-accent" />
          Markdown 编辑器
        </span>
        <div className="flex items-center gap-2">
          <button
            onClick={() => setClearConfirmOpen(true)}
            disabled={!richTextHtml && !markdown && !generatedHtml}
            className="flex h-6 w-6 items-center justify-center rounded-md border border-app-border bg-app-surface text-app-text-tertiary transition hover:bg-red-50 hover:text-red-500 hover:border-red-200 disabled:cursor-not-allowed disabled:opacity-30"
            title="清空全部内容"
          >
            <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24"><path d="M3 6h18M8 6V4a1 1 0 011-1h6a1 1 0 011 1v2M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6M10 11v6M14 11v6" /></svg>
          </button>
          <button
            onClick={() => setToolbarExpanded((v) => !v)}
            title={toolbarExpanded ? "收起 Markdown 工具栏" : "展开 Markdown 工具栏"}
            className="flex cursor-pointer items-center gap-1 whitespace-nowrap rounded-lg border border-app-border bg-app-surface px-3 py-1.5 text-[11px] font-medium text-app-text-secondary transition hover:bg-app-hover"
          >
        {toolbarExpanded ? (
            <>
              <svg className="h-3.5 w-3.5 flex-shrink-0" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24"><path d="M18 15l-6-6-6 6" /></svg>
              <span>收起 Markdown 工具栏</span>
            </>
          ) : (
            <>
              <svg className="h-3.5 w-3.5 flex-shrink-0" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24"><path d="M6 9l6 6 6-6" /></svg>
              <span>展开 Markdown 工具栏</span>
            </>
          )}
        </button>
        </div>
      </div>
      {/* Markdown 快捷工具栏 */}
      {toolbarExpanded && (
      <div className="border-b border-app-border px-3 py-1.5">
        <div className="space-y-1.5">
            <div className="flex gap-1">
              <button onClick={() => insertMarkdown("#", "标题")} className="cursor-pointer rounded-md border border-app-border px-3 py-1 text-[11px] font-bold text-app-text-secondary transition hover:bg-app-hover hover:text-app-accent" title="H1 标题"># 标题</button>
              <button onClick={() => insertMarkdown("##", "章节")} className="cursor-pointer rounded-md border border-app-border px-3 py-1 text-[11px] font-bold text-app-text-secondary transition hover:bg-app-hover hover:text-app-accent" title="H2 章节">## 章节</button>
              <button onClick={() => insertMarkdown("###", "小标题")} className="cursor-pointer rounded-md border border-app-border px-3 py-1 text-[11px] font-bold text-app-text-secondary transition hover:bg-app-hover hover:text-app-accent" title="H3 小标题">### 小标题</button>
            </div>
            <div className="flex gap-1">
              <button onClick={() => insertMarkdown("**", "加粗文字")} className="cursor-pointer rounded-md border border-app-border px-3 py-1 text-[11px] font-bold text-app-text-secondary transition hover:bg-app-hover hover:text-app-accent" title="加粗">B 加粗</button>
              <button onClick={() => insertMarkdown("*", "斜体文字")} className="cursor-pointer rounded-md border border-app-border px-3 py-1 text-[11px] font-bold italic text-app-text-secondary transition hover:bg-app-hover hover:text-app-accent" title="斜体">I 斜体</button>
              <button onClick={() => insertMarkdown("==", "高亮文字")} className="cursor-pointer rounded-md border border-app-border px-3 py-1 text-[11px] font-bold text-app-text-secondary transition hover:bg-app-hover hover:text-app-accent" title="高亮">== 高亮</button>
              <button onClick={() => insertMarkdown("<u>", "下划线文字")} className="cursor-pointer rounded-md border border-app-border px-3 py-1 text-[11px] font-bold text-app-text-secondary transition hover:bg-app-hover hover:text-app-accent" title="下划线"><u>U</u> 下划线</button>
              <button onClick={() => insertMarkdown("LINK", "链接文字")} className="cursor-pointer rounded-md border border-app-border px-3 py-1 text-[11px] font-bold text-app-text-secondary transition hover:bg-app-hover hover:text-app-accent" title="链接">LINK 链接</button>
              <button onClick={() => insertMarkdown("~~", "删除线文字")} className="cursor-pointer rounded-md border border-app-border px-3 py-1 text-[11px] font-bold text-app-text-secondary transition hover:bg-app-hover hover:text-app-accent" title="删除线">~~ 删除线</button>
            </div>
            <div className="flex gap-1">
              <button onClick={() => insertMarkdown(">", "引用内容")} className="cursor-pointer rounded-md border border-app-border px-3 py-1 text-[11px] font-bold text-app-text-secondary transition hover:bg-app-hover hover:text-app-accent" title="引用内容">&gt; 引用内容</button>
              <button onClick={() => insertMarkdown("-", "列表项")} className="cursor-pointer rounded-md border border-app-border px-3 py-1 text-[11px] font-bold text-app-text-secondary transition hover:bg-app-hover hover:text-app-accent" title="无序列表">- 无序列表</button>
              <button onClick={() => insertMarkdown("1.", "列表项")} className="cursor-pointer rounded-md border border-app-border px-3 py-1 text-[11px] font-bold text-app-text-secondary transition hover:bg-app-hover hover:text-app-accent" title="有序列表">1. 有序列表</button>
              <button onClick={() => insertMarkdown("[]", "任务内容")} className="cursor-pointer rounded-md border border-app-border px-3 py-1 text-[11px] font-bold text-app-text-secondary transition hover:bg-app-hover hover:text-app-accent" title="任务列表">[ ] 任务列表</button>
              <button onClick={() => insertMarkdown("<small>", "注释文字")} className="cursor-pointer rounded-md border border-app-border px-3 py-1 text-[11px] font-bold text-app-text-secondary transition hover:bg-app-hover hover:text-app-accent" title="小字注释">注 小字</button>
            </div>
            <div className="flex gap-1">
              <button onClick={() => insertMarkdown("\x60", "代码")} className="cursor-pointer rounded-md border border-app-border px-3 py-1 text-[11px] font-bold text-app-text-secondary transition hover:bg-app-hover hover:text-app-accent" title="行内代码">` 行内代码</button>
              <button onClick={() => insertMarkdown("IMG", "图片说明")} className="cursor-pointer rounded-md border border-app-border px-3 py-1 text-[11px] font-bold text-app-text-secondary transition hover:bg-app-hover hover:text-app-accent" title="图片">IMG 图片</button>
              <button onClick={() => insertMarkdown("</>", "代码示例")} className="cursor-pointer rounded-md border border-app-border px-3 py-1 text-[11px] font-bold text-app-text-secondary transition hover:bg-app-hover hover:text-app-accent" title="代码块">&lt;/&gt; 代码</button>
              <button onClick={() => insertMarkdown("---", "")} className="cursor-pointer rounded-md border border-app-border px-3 py-1 text-[11px] font-bold text-app-text-secondary transition hover:bg-app-hover hover:text-app-accent" title="分割线">--- 分割线</button>
              <button
                onClick={() => {
                  if (!getSecret('imgbb_api_key')) { setShowMdImgbbPrompt(true); return }
                  ;(document.getElementById('gzh-md-img-upload') as HTMLInputElement)?.click()
                }}
                disabled={mdUploading}
                title="上传图片"
                className="cursor-pointer rounded-md border border-app-border px-3 py-1 text-[11px] font-medium text-app-text-secondary transition hover:border-app-accent/30 hover:bg-app-accent-light hover:text-app-accent disabled:opacity-50"
              >
                {mdUploading ? (
                  <svg className="inline h-3 w-3 animate-spin" viewBox="0 0 24 24" fill="none">
                    <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" className="opacity-20" />
                    <path d="M12 2a10 10 0 0 1 10 10" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
                  </svg>
                ) : (
                  <svg className="inline h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
                    <circle cx="8.5" cy="8.5" r="1.5" />
                    <polyline points="21 15 16 10 5 21" />
                  </svg>
                )}
                {" "}上传图片
              </button>
              <input id="gzh-md-img-upload" type="file" accept="image/*" className="hidden"
                onChange={(e) => { const f = e.target.files?.[0]; if (f) { handleMdUpload(f); e.target.value = '' } }} />
            </div>
          </div>
      </div>
      )}
      <div className="relative flex-1 overflow-hidden">
        <textarea
          ref={mdTextareaRef}
          value={markdown}
          onChange={(e) => setMarkdown(e.target.value)}
          onScroll={(e) => {
            const base = mdSpinnerBaseRef.current
            if (base) {
              setMdSpinnerPos({ top: base.top - e.currentTarget.scrollTop, left: base.left - e.currentTarget.scrollLeft })
            }
          }}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === "z" && !e.shiftKey) {
              e.preventDefault()
              handleUndo()
            }
            if ((e.ctrlKey || e.metaKey) && (e.key === "y" || (e.key === "z" && e.shiftKey))) {
              e.preventDefault()
              handleRedo()
            }
          }}
          className="md-editor"
          placeholder="在这里输入或粘贴 Markdown 文章..."
          spellCheck={false}
        />
        {mdUploading && mdSpinnerPos && (
          <div
            className="pointer-events-none absolute z-10"
            style={{ top: mdSpinnerPos.top, left: mdSpinnerPos.left }}
          >
            <div className="flex items-center gap-1.5 rounded-full border border-app-border bg-app-surface px-2 py-1 shadow-sm">
              <svg className="h-3.5 w-3.5 animate-spin text-app-accent" viewBox="0 0 24 24" fill="none">
                <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" className="opacity-20" />
                <path d="M12 2a10 10 0 0 1 10 10" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
              </svg>
              <span className="text-[10px] text-app-text-secondary">上传中</span>
            </div>
          </div>
        )}
      </div>

      <div className="border-t border-app-border px-3 py-2.5">
        {streamStatus === "streaming" ? (
          <button
            onClick={handleStop}
            className="flex w-full items-center justify-center gap-2 rounded-lg bg-red-500 py-2 text-xs font-semibold text-white transition hover:bg-red-600"
          >
            <span className="h-2 w-2 animate-pulse rounded-full bg-white" />
            渲染中，点击可中断渲染{'.'.repeat(dotCount)}
          </button>
        ) : (
          <button
            onClick={handleTypeset}
            disabled={!markdown.trim()}
            className="flex w-full items-center justify-center gap-2 rounded-lg bg-app-accent py-2 text-xs font-semibold text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
          >
            排版渲染 →
          </button>
        )}
        {streamStatus === "error" && (
          <p className="mt-1.5 text-[10px] text-red-500">{streamProgress}</p>
        )}
      </div>
      <ImgbbPrompt show={showMdImgbbPrompt} onClose={() => setShowMdImgbbPrompt(false)} />
    </div>
  )
}

/** 裁剪 HTML 字符串，只保留第一个真实标签到最后一个闭合标签之间的内容，
 *  同时剥离 HTML 注释（元信息等，程序内部解析用，不显示在最终渲染里） */
function stripNonHtmlEdges(html: string): string {
  const clean = html.replace(/<!--[\s\S]*?-->/g, '').trim()
  const firstTagIdx = clean.search(/<[a-zA-Z][^>]*>/)
  if (firstTagIdx === -1) return clean
  const lastClose = clean.match(/<\/[a-zA-Z][^>]*>\s*$/)
  const lastGt = clean.lastIndexOf('>')
  const endIdx = lastClose
    ? (lastClose.index ?? 0) + lastClose[0].length
    : (lastGt !== -1 ? lastGt + 1 : -1)
  if (endIdx <= firstTagIdx) return clean
  return clean.substring(firstTagIdx, endIdx).trim()
}

function extractHtml(text: string): string {
  let cleaned = text.trim()
  if (!cleaned) return ''

  // 优先收集所有 ```html 代码块：模型常把说明文字放在围栏外，
  // 只取围栏内的 HTML，避免开头/结尾混入"提示词/思考内容"
  const htmlFences: string[] = []
  const fenceRe = /```html\s*\n?([\s\S]*?)```/gi
  let m: RegExpExecArray | null
  while ((m = fenceRe.exec(cleaned)) !== null) {
    const c = m[1].trim()
    if (c) htmlFences.push(c)
  }
  if (htmlFences.length > 0) {
    cleaned = htmlFences.join('\n\n')
  } else {
    const firstFence = cleaned.indexOf("```")
    const lastFence = cleaned.lastIndexOf("```")
    if (firstFence !== -1) {
      if (firstFence === lastFence) {
        cleaned = cleaned.substring(lastFence + 3).trim()
      } else {
        cleaned = cleaned.substring(firstFence + 3, lastFence).trim()
      }
      cleaned = cleaned.replace(/^[a-zA-Z#]+\n?/, '').trim()
    }
  }

  const bodyMatch = cleaned.match(/<body[^>]*>([\s\S]*)<\/body>/i)
  if (bodyMatch) return stripNonHtmlEdges(bodyMatch[1].trim())

  const firstSection = cleaned.indexOf('<section')
  const lastSectionEnd = cleaned.lastIndexOf('</section>')
  if (firstSection !== -1 && lastSectionEnd !== -1) {
    return stripNonHtmlEdges(cleaned.substring(firstSection, lastSectionEnd + '</section>'.length))
  }

  if (/<[\w]+[^>]*>/.test(cleaned)) {
    return stripNonHtmlEdges(cleaned)
  }

  return cleaned
}

function replaceDatePlaceholders(html: string): string {
  const now = new Date()
  const year = now.getFullYear()
  const month = String(now.getMonth() + 1).padStart(2, "0")
  const day = String(now.getDate()).padStart(2, "0")
  const today = `${year}年${month}月${day}日`
  const todayShort = `${year}/${month}/${day}`

  return html
    .replace(/\{\{日期\}\}/g, today)
    .replace(/\{\{日期短\}\}/g, todayShort)
    .replace(/\{\{年份\}\}/g, String(year))
    .replace(/\{\{月份\}\}/g, `${year}年${month}月`)
    .replace(/\{\{DATE\}\}/g, today)
    .replace(/\{\{month\}\}/g, `${year}年${month}月`)
}

function replaceDivWithSection(html: string): string {
  return html
    .replace(/<div(\s[^>]*)?>/gi, (_match, attrs) => attrs ? `<section${attrs}>` : '<section>')
    .replace(/<\/div>/gi, '</section>')
}

/** 去除微信不支持的 CSS 属性，防止布局在微信编辑器中崩溃 */
function removeUnsupportedWechatCss(html: string): string {
  return html
    .replace(/\sid\s*=\s*["'][^"']*["']/gi, '')
    .replace(/\sclass\s*=\s*["'][^"']*["']/gi, '')
    // position:absolute 常被模型用来做"卡片左侧序号/角标"（如 <span style="left:16px;top:16px;width:24px;…">）。
    // 微信不支持定位，删掉 position 后若直接变 inline，width/height 失效会导致序号"变扁、换行"。
    // 兜底：删除定位的同时补 display:inline-block，保证圆点尺寸生效、不扁且微信兼容
    .replace(/(style="[^"]*?)position\s*:\s*absolute\s*;?/gi, (_m, prefix: string) =>
      prefix + (/(?:^|;)\s*(left|top|width|height)\s*:/.test(prefix) ? 'display:inline-block;' : '')
    )
    .replace(/position\s*:\s*(fixed|sticky)\s*;?/gi, '')
    .replace(/float\s*:\s*(left|right|none|inline-start|inline-end)\s*;?/gi, '')
    .replace(/overflow-x:\s*auto;?/gi, '')
    .replace(/overflow-y:\s*auto;?/gi, '')
    .replace(/\s*overflow:\s*auto\s*;?/gi, ' ')
    // 对 overflow-x:scroll 容器，检查整段 style 属性，缺少 white-space:nowrap 时再补充
    .replace(/style=(["'])([^"']*)\1/gi, (_match, quote: string, styleVal: string) => {
      if (!/overflow-x\s*:\s*scroll/i.test(styleVal) || /white-space\s*:\s*nowrap/i.test(styleVal)) {
        return `style=${quote}${styleVal}${quote}`
      }
      const next = styleVal.replace(/overflow-x\s*:\s*scroll\s*;?/gi, 'overflow-x:scroll;white-space:nowrap;')
      return `style=${quote}${next}${quote}`
    })
}

/** 模型可能输出的寒暄/说明性开场白，识别后整段剥离（面向用户的操作提示，不属于正文） */
const CHITCHAT_OPENERS = /^(好的|好嘞|收到|没问题|可以，|我来帮你|我帮你|让我来|让我帮你|我来|我将|我这就|以下是根据|以下为|以下是|下面是根据|这是根据|这是排版|根据你的|根据您|已为你|为你排版|正在为你|现在开始)/
const CHITCHAT_TASKS = /(排版|渲染|生成|转换|HTML|公众号|样式|主题)/
/** 结尾的说明性收尾语，同样剥离 */
const CHITCHAT_CLOSERS = /^(以上就是|以上是|以上为|希望你喜欢|希望有帮助|如果觉得有用|如果对你有|谢谢阅读|感谢阅读|欢迎点赞|欢迎关注)/

function isChitchatText(text: string): boolean {
  const t = text.trim()
  if (!t || t.length > 120) return false
  if (CHITCHAT_CLOSERS.test(t)) return true
  return CHITCHAT_OPENERS.test(t) && CHITCHAT_TASKS.test(t)
}

/** 剥离模型在正文开头/结尾输出的寒暄、说明文字（如"我来帮你把这篇…排版成…"），
 *  这些是面向用户的操作提示，不应出现在最终渲染结果里 */
function stripOpeningChitchat(html: string): string {
  try {
    const doc = new DOMParser().parseFromString(html, "text/html")
    const body = doc.body

    // 找第一个有内容的节点（通常是全局容器 <section>）
    const topChildren = Array.from(body.childNodes).filter(
      (n) => n.nodeType === Node.ELEMENT_NODE || (n.textContent || "").trim()
    )
    const target = topChildren[0] && topChildren[0].nodeType === Node.ELEMENT_NODE
      ? (topChildren[0] as HTMLElement)
      : (body as HTMLElement)

    // 开头剥离（最多 2 个寒暄节点）
    let removedStart = 0
    for (const child of Array.from(target.childNodes)) {
      const text = (child.textContent || "").trim()
      if (!text) continue
      if (isChitchatText(text) && removedStart < 2) {
        target.removeChild(child)
        removedStart++
        continue
      }
      break
    }

    // 结尾剥离（最多 1 个收尾节点）
    let removedTail = false
    const tailChildren = Array.from(target.childNodes).reverse()
    for (const child of tailChildren) {
      const text = (child.textContent || "").trim()
      if (!text) continue
      if (CHITCHAT_CLOSERS.test(text)) {
        target.removeChild(child)
        removedTail = true
        break
      }
      break
    }

    // 没有删除任何节点：说明没有寒暄/收尾语，原样返回，不做任何 DOM 重排，
    // 保证内联样式、属性写法（下划线/加粗/标题/颜色）与模型输出完全一致，微信复制不受影响
    if (removedStart === 0 && !removedTail) return html

    return doc.body.innerHTML
  } catch {
    return html
  }
}

const SKIP_PUNCT_TAGS = new Set(["code", "pre", "style", "script"])
const BLOCK_PUNCT_TAGS = new Set(["p", "section", "li", "blockquote", "h1", "h2", "h3", "h4", "h5", "h6", "td", "th", "figcaption"])
const CODE_PUNCT_STYLE_RE = /monospace|white-space\s*:\s*pre|courier|consolas|sf mono/i

interface QuoteState {
  doubleCount: number
  singleCount: number
}

/** 修正正文中的半角标点为全角（仅处理非代码区域的文本节点，按块级元素追踪引号配对） */
function fixHalfWidthPunctuation(html: string): string {
  try {
    const doc = new DOMParser().parseFromString(html, "text/html")

    function walk(node: Node, quoteState: QuoteState): void {
      if (node.nodeType === Node.TEXT_NODE) {
        const val = node.nodeValue
        if (val) {
          const fixed = fixTextPunctuation(val, quoteState)
          if (fixed !== val) {
            node.nodeValue = fixed
          }
        }
        return
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return

      const el = node as HTMLElement
      const tag = el.tagName.toLowerCase()
      const style = el.getAttribute("style") || ""
      if (SKIP_PUNCT_TAGS.has(tag) || CODE_PUNCT_STYLE_RE.test(style)) {
        return
      }

      const nextState: QuoteState = BLOCK_PUNCT_TAGS.has(tag)
        ? { doubleCount: 0, singleCount: 0 }
        : quoteState

      for (const child of Array.from(el.childNodes)) {
        walk(child, nextState)
      }
    }

    walk(doc.body, { doubleCount: 0, singleCount: 0 })
    return doc.body.innerHTML
  } catch {
    return html
  }
}

function fixTextPunctuation(text: string, quoteState: QuoteState): string {
  // 先处理连续三点 → 省略号
  const normalized = text.replace(/\.\.\./g, "\u2026")
  const chars = Array.from(normalized)
  let result = ""

  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]
    if (ch === '"') {
      quoteState.doubleCount++
      result += quoteState.doubleCount % 2 === 1 ? "\u201C" : "\u201D"
    } else if (ch === "'") {
      const prev = i > 0 ? chars[i - 1] : ""
      const next = i + 1 < chars.length ? chars[i + 1] : ""
      // 保留英文缩写/所有格中的撇号（如 don't、it's）
      if (/[A-Za-z]/.test(prev) && /[A-Za-z]/.test(next)) {
        result += ch
      } else {
        quoteState.singleCount++
        result += quoteState.singleCount % 2 === 1 ? "\u2018" : "\u2019"
      }
    } else if (ch === "," && /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(result.slice(-1))) {
      result += "\uFF0C"
    } else if (ch === "." && /[\u4e00-\u9fff]/.test(result.slice(-1))) {
      result += "\u3002"
    } else if (ch === "?" && /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(result.slice(-1))) {
      result += "\uFF1F"
    } else if (ch === "!" && /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(result.slice(-1))) {
      result += "\uFF01"
    } else if (ch === ":" && /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(result.slice(-1))) {
      result += "\uFF1A"
    } else if (ch === ";" && /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(result.slice(-1))) {
      result += "\uFF1B"
    } else if (ch === "(" && /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(result.slice(-1))) {
      result += "\uFF08"
    } else if (ch === ")" && /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(result.slice(-1))) {
      result += "\uFF09"
    } else {
      result += ch
    }
  }
  return result
}

function ensureSpanLeaf(html: string) {
  try {
    const doc = new DOMParser().parseFromString(html, "text/html")
    // 1. 展开含元素子节点的非法 leaf：微信要求 leaf 内只能有纯文本，
    //    若 leaf 内嵌套带样式标签（如 <span leaf=""><span style="border-bottom…">文字</span></span>），
    //    粘贴到公众号后内部样式会被忽略 → 下划线/加粗失效。
    //    装饰空元素 <span leaf=""><br></span> 是合法形式，保留不动。
    const leafSpans = doc.body.querySelectorAll('span[leaf]')
    for (let i = leafSpans.length - 1; i >= 0; i--) {
      const ls = leafSpans[i]
      let hasRealElement = false
      for (let j = 0; j < ls.childNodes.length; j++) {
        const c = ls.childNodes[j]
        if (c.nodeType === Node.ELEMENT_NODE && c.nodeName !== 'BR') { hasRealElement = true; break }
      }
      if (!hasRealElement || !ls.parentNode) continue
      // unwrap：子节点全部上提到父级后删除 leaf，随后由第 2 步统一对文本重包 leaf
      const parent = ls.parentNode
      while (ls.firstChild) parent.insertBefore(ls.firstChild, ls)
      parent.removeChild(ls)
    }
    // 2. 文本节点包 leaf
    const walk = document.createTreeWalker(doc.body, 4)
    const nodes: Node[] = []
    while (walk.nextNode()) nodes.push(walk.currentNode)
    for (let i = nodes.length - 1; i >= 0; i--) {
      const n = nodes[i]
      const txt = (n.textContent || "").trim()
      if (!txt || !n.parentElement) continue
      if (n.parentElement.tagName === "SPAN" && n.parentElement.hasAttribute("leaf")) continue
      const s = doc.createElement("span")
      s.setAttribute("leaf", "")
      s.textContent = n.textContent
      n.parentElement.replaceChild(s, n)
    }
    return doc.body.innerHTML
  } catch { return html }
}

/** 确保输出末尾有空行（</section> 前至少有一个 <br>） */
function ensureTrailingLineBreak(html: string): string {
  // 在 </section> 之前插入 <br>，确保复制到公众号后可继续输入内容
  // 只插一个，避免多渲染时重复叠加
  return html.replace(/(<br\s*\/?>\s*)*<\/section>\s*$/i, '<br></section>')
}
