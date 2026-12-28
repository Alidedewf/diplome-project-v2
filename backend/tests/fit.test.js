import request from 'supertest'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { prisma } from '../src/db.js'
import { buildFit, importantAspects, resetFitCache } from '../src/services/fit.js'
import { app, registerUser } from './helpers.js'

// «Подойдёт ли вам» (2.9). Свой раздел из 10 книг со сводками — доли по каталогу считаются руками:
//   plot хвалят у всех 10 (L1–L4 понравились: observed 4 = expected 4 — не важно)
//   characters — только у L1–L3: observed 3, expected 4·0,3 = 1,2, вес (3 − 1,2)/√2,2 = 1,21
//   style — у L1–L3 и C1–C3: observed 3, expected 4·0,6 = 2,4, вес 0,6/√3,4 = 0,33
//   world — у L1 и L2: observed 2 < 3
const base = { section: 'Fit Section', category: 'Fit Section', ratingsCount: 3 }
const make = (key, extra = {}) => ({ ...base, id: `F0000000${key}`, title: `Fit Story ${key}`, author: `Fitter ${key}`, ...extra })
const L = ['L1', 'L2', 'L3', 'L4'].map((k) => make(k))
const C = ['C1', 'C2', 'C3', 'C4', 'C5'].map((k) => make(k))
const T = make('T1')
const bare = make('B1')
const l4Edition = make('E4', { title: 'Fit Story L4: The Illustrated Edition', author: 'Fitter L4' })
const BOOKS = [...L, ...C, T, bare, l4Edition]

const item = (aspect, verdict, rank, extra = {}) =>
  ({ rank, kind: 'aspect', aspect, labelRu: `Метка ${aspect}`, verdict, sharePos: 0.5, mentions: 8, quoteNeg: `Bad ${aspect}`, ...extra })
const praise = (aspects) => aspects.map((a, i) => item(a, 'praise', i + 1))
const summary = (bookId, items) => prisma.reviewSummary.create({ data: { bookId, analyzed: 20, items: { create: items } } })

beforeAll(async () => {
  await prisma.book.createMany({ data: BOOKS })
  await summary(L[0].id, praise(['plot', 'characters', 'style', 'world']))
  await summary(L[1].id, praise(['plot', 'characters', 'style', 'world']))
  await summary(L[2].id, praise(['plot', 'characters', 'style']))
  await summary(L[3].id, praise(['plot']))
  for (const [i, b] of C.entries()) await summary(b.id, praise(i < 3 ? ['plot', 'style'] : ['plot']))
  await summary(T.id, [
    item('plot', 'praise', 1), item('characters', 'mixed', 2), item('pace', 'criticize', 3),
    item('ending', 'criticize', 4), item('clarity', 'criticize', 5),
  ])
  resetFitCache()
})
afterAll(async () => {
  await prisma.book.deleteMany({ where: { id: { in: BOOKS.map((b) => b.id) } } })
  resetFitCache()
})

const reader = async (books) => {
  const u = await registerUser()
  for (const b of books) await request(app).put(`/api/me/ratings/${b.id}`).set(u.auth).send({ value: 5 }).expect(200)
  return u
}
const fit = async (book, u) => (await request(app).get(`/api/books/${book.id}/fit`).set(u.auth).expect(200)).body
const caution = (aspect) => ({ aspect, label: `Метка ${aspect}`, sharePos: 0.5, mentions: 8, quoteNeg: `Bad ${aspect}` })

describe('GET /books/:id/fit', () => {
  it('ready: важный аспект, о котором пишут в отзывах, и до двух «ругают»', async () => {
    const body = await fit(T, await reader(L))
    expect(body).toEqual({
      status: 'ready',
      likedBooks: 4,
      matches: [{ aspect: 'characters', label: 'Метка characters', verdict: 'mixed', sharePos: 0.5, mentions: 8, likedPraised: 3, likedTotal: 4 }],
      cautions: [caution('pace'), caution('ending')],
    })
  })

  it('издание без своей сводки берёт чужую; два издания — одна книга', async () => {
    const body = await fit(T, await reader([...L.slice(0, 3), l4Edition, L[3]]))
    expect(body).toMatchObject({ status: 'ready', likedBooks: 4 })
  })

  it('need_more, когда понравившихся книг со сводкой меньше трёх', async () => {
    expect(await fit(T, await reader([L[0], L[1], bare]))).toEqual({ status: 'need_more', likedBooks: 2, matches: [], cautions: [] })
    expect(await fit(T, await reader([]))).toMatchObject({ status: 'need_more', likedBooks: 0 })
  })

  it('no_data: у книги нет сводки или пересечения нет, а ругать нечего', async () => {
    const u = await reader(L)
    expect(await fit(bare, u)).toEqual({ status: 'no_data', likedBooks: 4, matches: [], cautions: [] })
    expect(await fit(C[4], u)).toEqual({ status: 'no_data', likedBooks: 4, matches: [], cautions: [] }) // у C5 только plot
  })

  it('гостю — 401, нет книги — 404', async () => {
    await request(app).get(`/api/books/${T.id}/fit`).expect(401)
    const u = await registerUser()
    await request(app).get('/api/books/NOPE000001/fit').set(u.auth).expect(404)
  })
})

describe('что важно читателю', () => {
  const liked = [
    { section: 's', praised: new Set(['plot', 'characters', 'style', 'world']) },
    { section: 's', praised: new Set(['plot', 'characters', 'style', 'world']) },
    { section: 's', praised: new Set(['plot', 'characters', 'style']) },
    { section: 's', praised: new Set(['plot']) },
  ]
  const shares = new Map([['s', new Map([['plot', 1], ['characters', 0.3], ['style', 0.6], ['world', 0.1]])]])

  it('observed ≥ 3 и больше ожидаемого, порядок по (observed − expected)/√(expected + 1)', () => {
    const got = importantAspects(liked, shares)
    expect(got.map((a) => a.aspect)).toEqual(['characters', 'style'])
    expect(got[0]).toMatchObject({ observed: 3, expected: expect.closeTo(1.2, 9), weight: expect.closeTo(1.8 / Math.sqrt(2.2), 9) })
    expect(got[1]).toMatchObject({ observed: 3, expected: expect.closeTo(2.4, 9), weight: expect.closeTo(0.6 / Math.sqrt(3.4), 9) })
  })

  it('не больше трёх', () => {
    const four = liked.map(() => ({ section: 's', praised: new Set(['a', 'b', 'c', 'd']) }))
    expect(importantAspects(four, new Map())).toHaveLength(3)
  })

  it('пересечения нет и ругать нечего — no_data', () => {
    const summaryOf = { aspects: [{ aspect: 'plot', label: 'Сюжет', verdict: 'praise' }] }
    expect(buildFit([{ aspect: 'style', observed: 3 }], summaryOf, 4).status).toBe('no_data')
  })
})
