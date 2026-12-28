// «Подойдёт ли вам эта книга» (решения.md 2.9): что читатель ценит — по сводкам отзывов понравившихся книг, и что об этом
// пишут в отзывах открытой книги. Это подсказка, а не прогноз оценки
import { prisma } from '../db.js'
import { bookColumns, toBook } from '../lib/books.js'
import { reviewSummaryFor, summarySourcesFor } from '../lib/review-summary.js'
import { loadProfile } from './recommender.js'

export const MIN_LIKED = 3 // понравившихся книг со сводкой
export const MIN_PRAISED = 3 // у стольких из них аспект хвалят
const IMPORTANT_MAX = 3
const NOT_TASTE = new Set(['edition']) // бумага и печать — про конкретное издание, а не про вкус читателя
const CAUTIONS_MAX = 2

// Доля книг раздела со сводкой, у которых аспект хвалят: Map раздел → Map аспект → доля. Один запрос на всё, кэш в памяти
// процесса (сводки перезаливаются редко: после load:review-summary — перезапуск сервера)
let shares = null
export function resetFitCache() {
  shares = null
}
async function loadShares() {
  const rows = await prisma.$queryRaw`
    WITH s AS MATERIALIZED (
      SELECT r.book_id, coalesce(b.section, '') AS section FROM review_summaries r JOIN books b ON b.id = r.book_id
    ),
    totals AS (SELECT section, count(*) AS total FROM s GROUP BY section)
    SELECT s.section, i.aspect, count(*)::float8 / t.total AS share
    FROM s JOIN review_summary_items i ON i.book_id = s.book_id AND i.kind = 'aspect' AND i.verdict = 'praise'
    JOIN totals t ON t.section = s.section
    GROUP BY s.section, i.aspect, t.total`
  const bySection = new Map()
  for (const r of rows) {
    if (!bySection.has(r.section)) bySection.set(r.section, new Map())
    bySection.get(r.section).set(r.aspect, r.share)
  }
  return bySection
}
function catalogShares() {
  // Пустой результат и ошибку не запоминаем: сводки ещё не загружены или база недоступна
  shares ??= loadShares().then((m) => {
    if (!m.size) shares = null
    return m
  }, (err) => {
    shares = null
    throw err
  })
  return shares
}

// Важные аспекты читателя. liked: [{ section, praised: Set аспектов }] по понравившимся книгам со сводкой
// observed — у скольких из них аспект хвалят, expected — сколько было бы у случайных книг тех же разделов.
// Важно: observed ≥ 3 и observed > expected; до 3, по (observed − expected) / √(expected + 1)
export function importantAspects(liked, bySection) {
  const observed = new Map()
  for (const b of liked) for (const a of b.praised) {
    if (!NOT_TASTE.has(a)) observed.set(a, (observed.get(a) ?? 0) + 1)
  }
  return [...observed].map(([aspect, n]) => {
    const expected = liked.reduce((sum, b) => sum + (bySection.get(b.section)?.get(aspect) ?? 0), 0)
    return { aspect, observed: n, expected, weight: (n - expected) / Math.sqrt(expected + 1) }
  }).filter((a) => a.observed >= MIN_PRAISED && a.observed - a.expected > 1e-9)
    .sort((a, b) => b.weight - a.weight || b.observed - a.observed || a.aspect.localeCompare(b.aspect))
    .slice(0, IMPORTANT_MAX)
}

// Ответ по важным аспектам и сводке книги (формат reviewSummaryFor)
export function buildFit(important, summary, likedBooks) {
  const empty = (status) => ({ status, likedBooks, matches: [], cautions: [] })
  if (!summary) return empty('no_data')
  if (likedBooks < MIN_LIKED) return empty('need_more')
  const matches = important.flatMap(({ aspect, observed }) => {
    const p = summary.aspects.find((x) => x.aspect === aspect)
    return p ? [{ aspect, label: p.label, verdict: p.verdict, sharePos: p.sharePos, mentions: p.mentions, likedPraised: observed, likedTotal: likedBooks }] : []
  })
  const matched = new Set(matches.map((m) => m.aspect))
  const cautions = summary.aspects.filter((p) => p.verdict === 'criticize' && !matched.has(p.aspect) && !NOT_TASTE.has(p.aspect)).slice(0, CAUTIONS_MAX)
    .map((p) => ({ aspect: p.aspect, label: p.label, sharePos: p.sharePos, mentions: p.mentions, quoteNeg: p.quoteNeg }))
  if (!matches.length && !cautions.length) return empty('no_data')
  return { status: 'ready', likedBooks, matches, cautions }
}

// GET /books/:id/fit → ответ или null, если книги нет. Саму открытую книгу в понравившихся не считаем
export async function fitFor(bookId, userId) {
  const [row] = await prisma.$queryRaw`SELECT ${bookColumns('b')} FROM books b WHERE b.id = ${bookId}`
  if (!row) return null
  const book = toBook(row)
  const [profile, summary] = await Promise.all([loadProfile(userId), reviewSummaryFor(book)])
  const sources = await summarySourcesFor(profile.liked.filter((b) => b.id !== bookId))
  if (!summary || sources.length < MIN_LIKED) return buildFit([], summary, sources.length)

  const [items, bySection] = await Promise.all([
    prisma.reviewSummaryItem.findMany({
      where: { bookId: { in: sources.map((s) => s.sourceId) }, kind: 'aspect', verdict: 'praise' },
      select: { bookId: true, aspect: true },
    }),
    catalogShares(),
  ])
  const byBook = new Map()
  for (const i of items) byBook.set(i.bookId, (byBook.get(i.bookId) ?? new Set()).add(i.aspect))
  const liked = sources.map((s) => ({ section: s.section, praised: byBook.get(s.sourceId) ?? new Set() }))
  return buildFit(importantAspects(liked, bySection), summary, sources.length)
}
