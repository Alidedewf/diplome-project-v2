import request from 'supertest'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { prisma } from '../src/db.js'
import { app } from './helpers.js'

// «За что хвалят» (2.9): параметр praise в /search и /books
const base = { section: 'Praise Section', category: 'Praise Section', ratingsCount: 3, rating: 4, weightedRating: 4 }
const BOOKS = [
  { id: 'P000000001', title: 'Lantern Praised Plot' },
  { id: 'P000000002', title: 'Lantern Mixed Plot' },
  { id: 'P000000003', title: 'Lantern Praised Style' },
  { id: 'P000000004', title: 'Lantern Silent' },
  { id: 'wd:Q90000077', title: 'Lantern Own', source: 'ru' },
].map((b) => ({ ...base, ...b }))
const summary = (bookId, aspect, verdict) => prisma.reviewSummary.create({
  data: { bookId, analyzed: 10, items: { create: [{ rank: 1, kind: 'aspect', aspect, labelRu: aspect, verdict, mentions: 5 }] } },
})
const ids = async (url) => {
  const res = await request(app).get(url).expect(200)
  return { ids: res.body.items.map((b) => b.id).sort(), total: res.body.total }
}

beforeAll(async () => {
  await prisma.book.createMany({ data: BOOKS })
  await summary(BOOKS[0].id, 'plot', 'praise')
  await summary(BOOKS[1].id, 'plot', 'mixed')
  await summary(BOOKS[2].id, 'style', 'praise')
})
afterAll(async () => {
  await prisma.book.deleteMany({ where: { id: { in: BOOKS.map((b) => b.id) } } })
})

describe('praise', () => {
  it('/books: только книги, у которых аспект хвалят', async () => {
    const section = encodeURIComponent(base.section)
    expect(await ids(`/api/books?section=${section}&praise=plot`)).toEqual({ ids: [BOOKS[0].id], total: 1 })
    expect(await ids(`/api/books?section=${section}&praise=style&sort=rating`)).toEqual({ ids: [BOOKS[2].id], total: 1 })
    expect((await ids(`/api/books?section=${section}`)).total).toBe(5)
  })

  it('/search: во всех режимах фильтр тот же', async () => {
    for (const mode of ['keyword', 'hybrid']) {
      expect(await ids(`/api/search?q=lantern&praise=plot&mode=${mode}`)).toEqual({ ids: [BOOKS[0].id], total: 1 })
    }
    expect((await ids('/api/search?q=lantern&praise=ending')).ids).toEqual([])
  })

  it('/books?sort=praise: сначала те, о ком аспект пишут чаще; без praise — 400', async () => {
    const more = [['P000000011', 0.2, 900], ['P000000012', 0.9, 30], ['P000000013', 0.5, 30]]
    await prisma.book.createMany({ data: more.map(([id, , ratingsCount]) => ({ ...base, id, title: `Beacon ${id.slice(-2)}`, ratingsCount })) })
    for (const [bookId, mentionShare] of more) {
      await prisma.reviewSummary.create({ data: { bookId, analyzed: 10, items: { create: [
        { rank: 1, kind: 'aspect', aspect: 'pace', labelRu: 'Темп', verdict: 'praise', mentions: 5, mentionShare }] } } })
    }
    const res = await request(app).get('/api/books?praise=pace&sort=praise').expect(200)
    expect(res.body.items.map((b) => b.id)).toEqual(['P000000012', 'P000000013', 'P000000011'])
    await request(app).get('/api/books?sort=praise').expect(400)
    await prisma.book.deleteMany({ where: { id: { in: more.map(([id]) => id) } } })
  })

  it('практическая польза — не для раздела Humor & Entertainment', async () => {
    const id = 'P000000021'
    await prisma.book.create({ data: { ...base, id, title: 'Beacon Fun', section: 'Humor & Entertainment' } })
    await summary(id, 'usefulness', 'praise')
    expect((await ids('/api/books?praise=usefulness')).ids).not.toContain(id)
    await prisma.book.delete({ where: { id } })
  })

  it('неизвестный аспект — 400', async () => {
    for (const url of ['/api/books?praise=humor', '/api/search?q=lantern&praise=humor']) {
      const res = await request(app).get(url).expect(400)
      expect(res.body.error.code).toBe('validation_error')
    }
  })
})
