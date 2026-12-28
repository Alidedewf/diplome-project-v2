import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DuckDBInstance } from '@duckdb/node-api'
import request from 'supertest'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadEmbeddings } from '../scripts/load-embeddings.js'
import { prisma } from '../src/db.js'
import { resetMl } from '../src/services/ml.js'
import { gatherCandidates, rankMix, weightedSum } from '../src/services/mix.js'
import { app, registerUser } from './helpers.js'

// «Смешать книги» (2.9). Векторы: ось 0 — зерно A, ось 1 — зерно B, ось 2 — тема пожелания
const MODEL = 'test/content-8' // = EMBEDDING_MODEL в vitest.config.js
const vec = (a, b, c = 0) => [a, b, c, 0, 0, 0, 0, 0.05]
const book = (n, title, v, extra = {}) => ({ id: `M00000000${n}`, title, author: `Mixer ${n}`, v, ratingsCount: 25, ...extra })
const A = book('A', 'Amber Gate', vec(1, 0))
const B = book('B', 'Basalt Crown', vec(0, 1))
const both = book(1, 'Common Ground', vec(1, 1))
const nearA = book(2, 'Leaning One', vec(1, 0.15))
const nearB = book(3, 'Leaning Two', vec(0.15, 1))
const theme = book(4, 'Third Theme', vec(0, 0, 1))
const few = book(5, 'Barely Rated', vec(1, 1), { ratingsCount: 5 })
const edition = book(6, 'Amber Gate: The Illustrated Edition', vec(1, 1))
const sameAuthor = book(7, 'Another By Mixer', vec(1, 1), { author: A.author })
const [x1, x2, x3] = [8, 9, 0].map((n, i) => book(n, `Prolific ${i}`, vec(1, 0.8 - i * 0.1), { author: 'Prolific Writer' }))
const noVector = book('N', 'No Vector', null)
const BOOKS = [A, B, both, nearA, nearB, theme, few, edition, sameAuthor, x1, x2, x3, noVector]
const dir = mkdtempSync(path.join(tmpdir(), 'bookmind-mix-'))

beforeAll(async () => {
  await prisma.book.createMany({ data: BOOKS.map(({ v: _v, ...b }) => ({ ...b, section: 'Mix Section', category: 'Mix Section' })) })
  const file = path.join(dir, 'emb.parquet').replaceAll('\\', '/')
  const values = BOOKS.filter((b) => b.v).map((b) => `('${b.id}', [${b.v.join(',')}]::FLOAT[], '${MODEL}')`).join(',')
  const duck = await (await DuckDBInstance.create(':memory:')).connect()
  await duck.run(`COPY (SELECT * FROM (VALUES ${values}) t(book_id, embedding, model)) TO '${file}' (FORMAT parquet)`)
  await loadEmbeddings({ file, databaseUrl: process.env.DATABASE_URL, log: () => {} })
})
afterAll(async () => {
  await prisma.embeddingModel.deleteMany({ where: { name: MODEL } })
  await prisma.book.deleteMany({ where: { id: { in: BOOKS.map((b) => b.id) } } })
  rmSync(dir, { recursive: true, force: true })
})
beforeEach(resetMl)
afterEach(() => vi.restoreAllMocks())

const mix = (query, auth = {}) => request(app).get('/api/mix').query(query).set(auth)
const ids = (body) => body.items.map((i) => i.book.id)
const pair = `${A.id},${B.id}`
const mlReplies = (vector) => vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
  new Response(JSON.stringify({ model: MODEL, dim: vector.length, vectors: [vector] })))

describe('GET /mix', () => {
  it('пересечение выше односторонних; формы ответа и closest', async () => {
    const { body } = await mix({ books: pair }).expect(200)
    expect(Object.keys(body).sort()).toEqual(['items', 'seeds', 'textUsed'])
    expect(body.seeds.map((b) => b.id)).toEqual([A.id, B.id])
    expect(body.textUsed).toBe(false)
    expect(Object.keys(body.items[0]).sort()).toEqual(['book', 'closest'])
    expect(body.items[0]).toMatchObject({ book: { id: both.id }, closest: 'all' })
    expect(body.items.find((i) => i.book.id === nearA.id).closest).toBe(A.id)
    expect(body.items.find((i) => i.book.id === nearB.id).closest).toBe(B.id)
  })

  it('без зёрен, их изданий и франшиз, без книг с малым числом оценок; автора — не больше 2', async () => {
    const got = ids((await mix({ books: pair, limit: 50 }).expect(200)).body)
    for (const b of [A, B, edition, sameAuthor, few]) expect(got).not.toContain(b.id)
    expect(got.filter((id) => [x1.id, x2.id, x3.id].includes(id))).toHaveLength(2)
  })

  it('веса сдвигают выдачу к зерну; limit', async () => {
    const toA = ids((await mix({ books: pair, weights: '100,1', limit: 50 }).expect(200)).body)
    expect(toA.indexOf(nearA.id)).toBeLessThan(toA.indexOf(nearB.id))
    const toB = ids((await mix({ books: pair, weights: '1,100', limit: 50 }).expect(200)).body)
    expect(toB.indexOf(nearB.id)).toBeLessThan(toB.indexOf(nearA.id))
    expect((await mix({ books: pair, limit: 2 }).expect(200)).body.items).toHaveLength(2)
  })

  it('пожелание словами — ещё одно зерно', async () => {
    mlReplies(vec(0, 0, 1))
    const { body } = await mix({ books: A.id, text: 'о третьем', limit: 50 }).expect(200)
    expect(body.textUsed).toBe(true)
    expect(body.items.find((i) => i.book.id === theme.id).closest).toBe('text')
  })

  it('ML-сервис не отвечает — без пожелания, textUsed false', async () => {
    const { body } = await mix({ books: A.id, text: 'что-то ещё' }).expect(200)
    expect(body.textUsed).toBe(false)
    expect(ids(body)[0]).toBe(nearA.id)
  })

  it('вошедшему — без скрытых и прочитанных', async () => {
    const u = await registerUser()
    await request(app).put(`/api/me/hidden/${both.id}`).set(u.auth).expect(200)
    await request(app).put(`/api/me/shelves/${nearA.id}`).set(u.auth).send({ shelf: 'read' }).expect(200)
    const got = ids((await mix({ books: pair, limit: 50 }, u.auth).expect(200)).body)
    expect(got).not.toContain(both.id)
    expect(got).not.toContain(nearA.id)
    expect(got).toContain(nearB.id)
  })

  it('404 — нет книги, 422 — нет вектора, 400 — плохой запрос', async () => {
    expect((await mix({ books: `${A.id},NOPE000001` }).expect(404)).body.error.code).toBe('book_not_found')
    expect((await mix({ books: `${A.id},${noVector.id}` }).expect(422)).body.error.code).toBe('no_vector')
    for (const query of [
      {}, { books: A.id }, { books: A.id, text: '  ' }, { books: `${A.id},${A.id}` }, { books: 'a,b,c,d' },
      { books: pair, weights: '50' }, { books: pair, weights: '0,50' }, { books: pair, weights: '1.5,50' },
      { books: pair, weights: '101,50' }, { books: pair, limit: 0 },
    ]) expect((await mix(query).expect(400)).body.error.code).toBe('validation_error')
  })
})

describe('балл микса', () => {
  it('z по пулу: Σ wᵢzᵢ + 0,5·min zᵢ; closest', () => {
    // Два зерна, три книги: в каждом столбце z = +1,2247, −1,2247 и 0
    const sims = new Map([['a', [0.9, 0.7]], ['b', [0.7, 0.9]], ['c', [0.8, 0.8]]])
    const ranked = rankMix(sims, [{ key: 'A', weight: 4 }, { key: 'B', weight: 1 }])
    expect(ranked.map((r) => r.id)).toEqual(['a', 'c', 'b'])
    expect(ranked.map((r) => r.closest)).toEqual(['A', 'all', 'B'])
    expect(ranked[0].score).toBeCloseTo(0.1225, 3) // 0,8·1,2247 − 0,2·1,2247 − 0,6124
    expect(ranked[1].score).toBeCloseTo(0, 6)
    expect(ranked[2].score).toBeCloseTo(-1.3472, 3)
    expect(weightedSum([[2, 0], [0, 5]], [3, 1])).toEqual([3, 1])
  })
})

describe('кандидаты при медленной базе', () => {
  const timeout = () => Promise.reject(Object.assign(new Error('timeout'), { code: '57014' }))

  it('список не успел дважды — берём остальные; успел со второго раза — берём его', async () => {
    let calls = 0
    const second = () => (calls++ ? Promise.resolve([{ id: 'b' }]) : timeout())
    expect(await gatherCandidates([async () => [{ id: 'a' }], timeout, second])).toEqual([{ id: 'a' }, { id: 'b' }])
  })

  it('не успел ни один — 503; другая ошибка не прячется', async () => {
    await expect(gatherCandidates([timeout, timeout])).rejects.toMatchObject({ status: 503, code: 'busy' })
    await expect(gatherCandidates([async () => [], () => Promise.reject(new Error('сломано'))])).rejects.toThrow('сломано')
  })
})
