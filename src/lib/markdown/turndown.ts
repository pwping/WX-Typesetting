import TurndownService from 'turndown'

const turndown = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
  bulletListMarker: '-',
  emDelimiter: '*',
  strongDelimiter: '**',
})

turndown.addRule('strikethrough', {
  filter: ['del', 's', 'strike'] as unknown as TurndownService.Filter,
  replacement: (content: string) => `~~${content}~~`,
})

turndown.addRule('underline', {
  filter: (node: HTMLElement) => node.nodeName === 'U' || node.nodeName === 'INS',
  replacement: (content: string) => `<u>${content}</u>`,
})

export function htmlToMarkdown(html: string): string {
  // 剥离富文本编辑器中未完成的图片上传占位节点
  const cleaned = html.replace(/<div[^>]*\bdata-upload-id="[^"]*"[^>]*>(?:[\s\S]*?<\/div>)?/gi, '')
  return turndown.turndown(cleaned).trim()
}
