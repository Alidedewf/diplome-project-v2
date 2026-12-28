import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DuckDBInstance } from '@duckdb/node-api'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { cleanText, cutText, loadReviews } from '../scripts/load-reviews.js'
import { prisma } from '../src/db.js'
import { app } from './helpers.js'

// Отзывы (2.9): порядок звёзд, потолок 10 на книгу, чистка текста. Оценок у книг мало — в чужие ленты не попадают
const base = { section: 'Literature & Fiction', category: 'Literature & Fiction', ratingsCount: 3 }
const [mixed, many, none] = ['V000000001', 'V000000002', 'V000000003'].map((id) => ({ ...base, id, title: `Reviews ${id}` }))
const ms = Date.UTC(2020, 4, 17, 23, 30)
const row = (book, rating, helpful, text = `${rating}★, полезность ${helpful}`, title = 'Заголовок') =>
  ({ book, rating, helpful, text, title })
const ROWS = [
  // Вперемешку: порядок в файле не важен
  ...[3, 1, 6, 2, 5, 4].map((h) => row(mixed.id, 5, h)),
  row(mixed.id, 1, 50),
  row(mixed.id, 1, 100, 'Плохо.<br />Очень &quot;плохо&quot; <i>правда</i>', 'It&#39;s bad'),
  row(mixed.id, 3, 999, '   '), // без текста — пропускается
  ...Array.from({ length: 14 }, (_, i) => row(many.id, 4, i, i === 13 ? 'слово '.repeat(600) : undefined)),
  row('NOPE000001', 5, 1),
]

const q = (v) => `'${String(v).replaceAll("'", "''")}'`
const dir = mkdtempSync(path.join(tmpdir(), 'bookmind-reviews-test-'))
const file = path.join(dir, 'reviews.parquet').replaceAll('\\', '/')
const load = () => loadReviews({ file, databaseUrl: process.env.DATABASE_URL, log: () => {} })
const get = (id, query = '') => request(app).get(`/api/books/${id}/reviews${query}`)

beforeAll(async () => {
  await prisma.book.createMany({ data: [mixed, many, none] })
  const values = ROWS.map((r, i) => `(${q(r.book)}, ${q(r.book)}, ${r.rating}::TINYINT, ${q(r.title)}, ${q(r.text)},
    ${r.helpful}, ${r.rating === 5}, ${ms}::BIGINT, ${q(`SECRET-USER-${i}`)})`).join(', ')
  const duck = await (await DuckDBInstance.create(':memory:')).connect()
  await duck.run(`COPY (SELECT * FROM (VALUES ${values})
    t(book_id, asin, rating, title, text, helpful_vote, verified, "timestamp", user_id)) TO '${file}' (FORMAT parquet)`)
})
afterAll(async () => {
  await prisma.book.deleteMany({ where: { id: { in: [mixed.id, many.id, none.id] } } })
  rmSync(dir, { recursive: true, force: true })
})

describe('загрузка отзывов', () => {
  it('до 10 на книгу, книги вне каталога пропущены; повторный запуск — тот же результат', async () => {
    const first = await load()
    expect(first).toEqual({ rows: 24, books: 2, reviews: 18, skippedBooks: 1 })
    expect(await load()).toEqual(first)
    expect(await prisma.bookReview.count()).toBe(18)
  })

  it('чистка и обрезка текста', () => {
    expect(cleanText('a<br/>b [[VIDEOID:xyz]] &amp; &#8217; <grin>')).toBe('a\nb  & ’ <grin>')
    expect(cutText('abc def', 7)).toBe('abc def')
    expect(cutText('abc defgh', 7)).toBe('abc…')
    expect(cutText('abc de fgh', 7)).toBe('abc de…')
    expect(cutText('x'.repeat(20), 10)).toBe(`${'x'.repeat(9)}…`)
    expect(cutText('😀'.repeat(8), 10)).toBe(`${'😀'.repeat(4)}…`)
  })
})

describe('GET /books/:id/reviews', () => {
  beforeAll(load)

  it('звёзды чередуются по их доле, внутри звезды — по полезности; форма без имён и user_id', async () => {
    const res = await get(mixed.id, '?limit=50').expect(200)
    expect(res.body.total).toBe(8)
    expect(res.body.items.map((r) => [r.rating, r.helpful])).toEqual(
      [[5, 6], [5, 5], [5, 4], [1, 100], [5, 3], [5, 2], [5, 1], [1, 50]])
    expect(res.body.items[3]).toEqual({
      rating: 1, title: "It's bad", text: 'Плохо.\nОчень "плохо" правда', verified: false, helpful: 100, date: '2020-05-17',
    })
    expect(JSON.stringify(res.body)).not.toMatch(/SECRET-USER|user/i)
  })

  it('по умолчанию 4, offset — дальше; длинный текст — до 2000 символов с «…»', async () => {
    expect((await get(mixed.id).expect(200)).body.items).toHaveLength(4)
    const page = (await get(mixed.id, '?limit=4&offset=6').expect(200)).body
    expect(page.items.map((r) => r.helpful)).toEqual([1, 50])
    expect(page.total).toBe(8)
    const [top] = (await get(many.id).expect(200)).body.items
    expect(top.text.length).toBeLessThanOrEqual(2000)
    expect(top.text.endsWith('слово…')).toBe(true)
  })

  it('нет отзывов — пусто, нет книги — 404, плохой limit — 400', async () => {
    expect((await get(none.id).expect(200)).body).toEqual({ items: [], total: 0 })
    expect((await get('NOPE000001').expect(404)).body.error.code).toBe('book_not_found')
    await get(mixed.id, '?limit=0').expect(400)
  })
})
