// «Смешать книги» (решения.md 2.9): книги на пересечении двух-трёх книг-зёрен и, по желанию, пожелания словами.
// Кандидаты — ближайшие по вектору к каждому зерну и к взвешенной сумме зёрен; балл — по z-оценкам внутри объединённого
// пула, а не по косинусам: у e5 у каждого текста своя шкала близости (4.12)
import { config } from '../config.js'
import { Prisma, prisma } from '../db.js'
import { bookColumns, toBook } from '../lib/books.js'
import { bookVectors, semanticSearch, similaritiesTo } from '../lib/embeddings.js'
import { bookNotFound, HttpError } from '../lib/http.js'
import { embedQuery } from './ml.js'
import { diversify } from './recommender.js'

export const CANDIDATES = 150 // ближайших к каждому зерну и к сумме
const MIN_RATINGS = 20
export const MIN_WEIGHT = 0.5 // вес слагаемого min(z): не пускает книги, близкие только к одному зерну
// × ln(1 + оценок): среди одинаково подходящих — известная. 20 оценок → +0,76, 700 → +1,64. При 0 в ряд шли книги с 20–40
// оценками, при 0,5 один бестселлер («Between the World and Me») попадал в любую смесь
const POPULARITY_WEIGHT = 0.25
export const EVEN_SPREAD = 0.5 // max(z) − min(z) меньше — книга одинаково близка ко всем ('all')

const unit = (v) => {
  const norm = Math.hypot(...v) || 1
  return v.map((x) => x / norm)
}

// Взвешенная сумма векторов зёрен (длина для косинуса не важна)
export function weightedSum(vectors, weights) {
  const units = vectors.map(unit)
  return units[0].map((_, d) => units.reduce((sum, v, i) => sum + weights[i] * v[d], 0))
}

// sims: Map id → [близость к зерну 0, 1, …] по всему пулу; seeds: [{ key: id книги | 'text', weight }]
// → [{ id, score, closest }] по убыванию балла. Балл = Σ wᵢ·zᵢ + 0,5·min(zᵢ) + popularity(id), веса в сумме — 1
export function rankMix(sims, seeds, popularity = () => 0) {
  const ids = [...sims.keys()]
  if (!ids.length) return []
  const stats = seeds.map((_, i) => {
    const values = ids.map((id) => sims.get(id)[i])
    const mean = values.reduce((a, b) => a + b, 0) / values.length
    const std = Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length)
    return { mean, std }
  })
  const total = seeds.reduce((a, s) => a + s.weight, 0)
  return ids.map((id) => {
    const z = sims.get(id).map((s, i) => (stats[i].std > 1e-12 ? (s - stats[i].mean) / stats[i].std : 0))
    const min = Math.min(...z)
    const max = Math.max(...z)
    const score = z.reduce((sum, v, i) => sum + (seeds[i].weight / total) * v, 0) + MIN_WEIGHT * min + popularity(id)
    return { id, score, closest: max - min < EVEN_SPREAD ? 'all' : seeds[z.indexOf(max)].key }
  }).sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
}

// Холодный индекс читается с диска дольше таймаута векторного пула — второй раз он уже в памяти
const retryTimeout = async (fn) => {
  try {
    return await fn()
  } catch (err) {
    if (err.code !== '57014') throw err
    return fn()
  }
}

// Списки кандидатов. Не успел и со второго раза — обходимся остальными списками (пул чуть меньше, баллы те же);
// не успел ни один — 503: повторный запрос через пару секунд пройдёт. Другие ошибки не прячем
export async function gatherCandidates(searches) {
  const results = await Promise.allSettled(searches.map(retryTimeout))
  const failed = results.filter((r) => r.status === 'rejected')
  const fatal = failed.find((r) => r.reason.code !== '57014')
  if (fatal) throw fatal.reason
  if (failed.length === results.length) throw new HttpError(503, 'busy', 'База ещё прогревается — попробуйте через несколько секунд')
  return results.flatMap((r) => (r.status === 'fulfilled' ? r.value ?? [] : []))
}

// bookIds — 1–3 разных id; weights — по порядку книг или undefined (поровну); text — пожелание словами
export async function mixBooks({ bookIds, weights, text, limit, userId }) {
  const rows = await prisma.$queryRaw`SELECT ${bookColumns('b')} FROM books b WHERE b.id = ANY(${bookIds}::varchar[])`
  const byId = new Map(rows.map((r) => [r.id, toBook(r)]))
  const books = bookIds.map((id) => {
    const book = byId.get(id)
    if (!book) throw bookNotFound(id)
    return book
  })
  const model = config.embeddingModel
  const vectors = await bookVectors(bookIds, { model })
  const without = books.find((b) => !vectors.has(b.id))
  if (without) throw new HttpError(422, 'no_vector', `У книги «${without.title}» нет вектора — смешать её не получится`)

  const seeds = books.map((b, i) => ({ key: b.id, weight: weights?.[i] ?? 1, vector: vectors.get(b.id) }))
  // Пожелание — ещё одно зерно с весом среднего; вектор другой модели с книгами не сравнить
  let textUsed = false
  if (text) {
    const emb = await embedQuery(text)
    if (emb && emb.model === model && emb.vector.length === seeds[0].vector.length) {
      const weight = seeds.reduce((a, s) => a + s.weight, 0) / seeds.length
      seeds.push({ key: 'text', weight, vector: emb.vector })
      textUsed = true
    }
  }

  const where = Prisma.sql`AND b.source = 'amazon' AND b.ratings_count >= ${MIN_RATINGS} AND NOT (b.id = ANY(${bookIds}::varchar[]))
    ${userId ? Prisma.sql`
      AND NOT EXISTS (SELECT 1 FROM hidden_books h WHERE h.user_id = ${userId} AND h.book_id = b.id)
      AND NOT EXISTS (SELECT 1 FROM shelves s WHERE s.user_id = ${userId} AND s.book_id = b.id AND s.shelf = 'read')` : Prisma.empty}`
  const queries = seeds.map((s) => s.vector)
  if (seeds.length > 1) queries.push(weightedSum(queries, seeds.map((s) => s.weight)))
  const found = await gatherCandidates(queries.map((vector) => () =>
    semanticSearch(vector, { model, limit: CANDIDATES, where, columns: bookColumns('b') })))
  const pool = new Map(found.map((r) => [r.id, r]))

  const sims = await retryTimeout(() => similaritiesTo([...pool.keys()], seeds.map((s) => s.vector), { model }))
  const ranked = rankMix(sims, seeds, (id) => POPULARITY_WEIGHT * Math.log(1 + pool.get(id).ratings_count))
  const closest = new Map(ranked.map((r) => [r.id, r.closest]))
  // Без изданий и франшиз самих зёрен; одно издание на название, не больше 2 книг автора (diversify)
  let picked = ranked.map((r) => toBook(pool.get(r.id)))
  for (const seed of books) picked = diversify(seed, picked, Infinity, { franchiseMax: 0 })
  return { seeds: books, items: picked.slice(0, limit).map((book) => ({ book, closest: closest.get(book.id) })), textUsed }
}
