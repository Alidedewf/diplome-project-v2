// Аспекты сводок отзывов (решения.md 3.6, 2.9) — параметр praise в /search и /books
import { z } from 'zod'
import { Prisma } from '../db.js'

export const ASPECTS = ['plot', 'characters', 'style', 'pace', 'ending', 'world', 'clarity', 'usefulness', 'depth',
  'author_view', 'engagement', 'illustrations']

export const praiseSchema = z.enum(ASPECTS, { error: `Аспект: ${ASPECTS.join(', ')}` }).optional()

// Книги, у которых аспект хвалят (индекс review_summary_items_praise_idx — условия kind / verdict должны совпадать с ним).
// У своих книг (ru / kz) сводок нет — в выдачу не попадают.
// Польза в «Humor & Entertainment» — ошибка типа книги: раздел считается нехудожественным, а в нём и романы
// («Ready Player One» хвалили бы за практическую пользу)
export const praised = (aspect, alias = 'b') => Prisma.sql`${aspect === 'usefulness'
  ? Prisma.sql`${Prisma.raw(alias)}.section IS DISTINCT FROM 'Humor & Entertainment' AND` : Prisma.empty} EXISTS (SELECT 1 FROM review_summary_items pr
  WHERE pr.book_id = ${Prisma.raw(alias)}.id AND pr.aspect = ${aspect} AND pr.kind = 'aspect' AND pr.verdict = 'praise')`

// Порядок «за что хвалят»: доля отзывов об аспекте в квадрате × ln(оценок). Просто по числу оценок первыми шли бы
// бестселлеры, где об аспекте пишут мимоходом
export const praiseOrder = (aspect, alias = 'b') => Prisma.sql`(SELECT pr.mention_share * pr.mention_share
  FROM review_summary_items pr WHERE pr.book_id = ${Prisma.raw(alias)}.id AND pr.aspect = ${aspect} AND pr.kind = 'aspect'
  AND pr.verdict = 'praise' LIMIT 1) * ln(1 + ${Prisma.raw(alias)}.ratings_count) DESC NULLS LAST`
