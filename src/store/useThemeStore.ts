import { create } from 'zustand'
import type { ThemeMeta, CustomTheme } from '../types'
import { BUILTIN_THEMES, invalidateThemeCache } from '../lib/themes/builtin'
import { getCustomThemes, deleteCustomTheme as deleteCustomThemeDb } from '../lib/storage/customThemes'

interface ThemeState {
  builtinThemes: ThemeMeta[]
  customThemes: CustomTheme[]
  selectedThemeId: string
  websiteThemeId: string
  loadCustomThemes: () => Promise<void>
  selectTheme: (id: string) => void
  setWebsiteTheme: (id: string) => void
  addCustomTheme: (theme: CustomTheme) => void
  deleteCustomTheme: (id: string) => Promise<void>
  getAllThemes: () => ThemeMeta[]
}

export const useThemeStore = create<ThemeState>((set, get) => ({
  builtinThemes: BUILTIN_THEMES,
  customThemes: [],
  selectedThemeId: localStorage.getItem('gzh_selected_theme') || BUILTIN_THEMES[0].id,
  websiteThemeId: localStorage.getItem('gzh_website_theme') || 'moyu-green',

  loadCustomThemes: async () => {
    const customs = await getCustomThemes()
    const currentId = get().selectedThemeId
    const exists = [...BUILTIN_THEMES, ...customs].some((t) => t.id === currentId)
    if (!exists) {
      const fallbackId = BUILTIN_THEMES[0].id
      localStorage.setItem('gzh_selected_theme', fallbackId)
      set({ customThemes: customs, selectedThemeId: fallbackId })
      return
    }
    set({ customThemes: customs })
  },

  selectTheme: (id: string) => {
    localStorage.setItem('gzh_selected_theme', id)
    set({ selectedThemeId: id })
  },

  setWebsiteTheme: (id: string) => {
    localStorage.setItem('gzh_website_theme', id)
    set({ websiteThemeId: id })
  },

  addCustomTheme: (theme: CustomTheme) => {
    set((state) => ({ customThemes: [...state.customThemes, theme] }))
  },

  deleteCustomTheme: async (id: string) => {
    const target = get().customThemes.find((t) => t.id === id)
    await deleteCustomThemeDb(id)
    if (target?.componentFile) {
      invalidateThemeCache(target.componentFile)
    }
    const state = get()
    const nextCustomThemes = state.customThemes.filter((t) => t.id !== id)
    // 如果删除的是当前选中的主题，切回第一个内置主题并同步持久化
    if (state.selectedThemeId === id) {
      const fallbackId = BUILTIN_THEMES[0].id
      localStorage.setItem('gzh_selected_theme', fallbackId)
      set({ selectedThemeId: fallbackId, customThemes: nextCustomThemes })
      return
    }
    set({ customThemes: nextCustomThemes })
  },

  getAllThemes: () => {
    const state = get()
    return [...state.builtinThemes, ...state.customThemes]
  },
}))
