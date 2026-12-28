// «Смешать книги» (решения.md 2.9): GET /mix?books=id1,id2[,id3]&weights=50,50&text=…&limit=12
//   → { seeds: Book[], items: [{ book, closest: id | 'text' | 'all' }], textUsed }
import { Router } from 'express'
import { z } from 'zod'
import { optionalAuth } from '../lib/auth.js'
import { parse } from '../lib/http.js'
import { mixBooks } from '../services/mix.js'

export const router = Router()

const list = (s) => s.split(',').map((x) => x.trim())

const mixSchema = z.object({
  books: z.string().transform(list).pipe(z.array(z.string().min(1, 'Пустой id книги'))
    .min(1).max(3, 'Не больше трёх книг')
    .refine((ids) => new Set(ids).size === ids.length, 'Книги не должны повторяться')),
  weights: z.string().transform(list).pipe(z.array(z.string().regex(/^\d+$/, 'Вес — целое число от 1 до 100')
    .transform(Number).pipe(z.number().min(1).max(100)))).optional(),
  text: z.string().trim().max(200).transform((s) => s || undefined).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(12),
}).superRefine((q, ctx) => {
  if (q.weights && q.weights.length !== q.books.length) {
    ctx.addIssue({ code: 'custom', path: ['weights'], message: 'Весов должно быть столько же, сколько книг' })
  }
  if (q.books.length === 1 && !q.text) {
    ctx.addIssue({ code: 'custom', path: ['books'], message: 'Нужно 2–3 книги или одна книга с пожеланием (text)' })
  }
})

router.get('/mix', optionalAuth, async (req, res) => {
  const { books: bookIds, weights, text, limit } = parse(mixSchema, req.query)
  res.json(await mixBooks({ bookIds, weights, text, limit, userId: req.user?.id }))
})
