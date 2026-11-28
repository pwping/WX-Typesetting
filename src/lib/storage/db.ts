import Dexie, { type Table } from 'dexie'
import type { CustomTheme, HistoryRecord } from '../../types'

export class AppDatabase extends Dexie {
  customThemes!: Table<CustomTheme, string>
  history!: Table<HistoryRecord, string>

  constructor() {
    super('gzh-typeset-db')
    this.version(1).stores({
      articles: 'id, title, createdAt, updatedAt',
      typesetResults: 'id, articleId, themeId, createdAt',
      customThemes: 'id, name, createdAt',
    })
    this.version(2).stores({
      history: 'id, title, createdAt',
    })
    this.version(3).stores({
      articles: null,
      typesetResults: null,
    })
  }
}

export const db = new AppDatabase()
