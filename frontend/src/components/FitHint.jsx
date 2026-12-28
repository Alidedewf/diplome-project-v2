import { BookHeart, TriangleAlert } from 'lucide-react'
import { useId } from 'react'
import { useFit } from '../api/queries.js'
import { useAuth } from '../auth/context.js'
import { ASPECTS } from '../lib/aspects.js'
import { plural } from '../lib/format.js'

// столько понравившихся книг нужно для подсказки (2.9)
const NEEDED = 3

const LIKED = { one: 'понравившаяся книга', few: 'понравившиеся книги', many: 'понравившихся книг' }
const NEED = { one: 'нужна', few: 'нужны', many: 'нужно' }
const OF_REVIEWS = { one: 'отзыва', few: 'отзывов', many: 'отзывов' }

// Что пишут об этом аспекте у открытой книги
function here(verdict, { acc, about }) {
  if (verdict === 'praise') return `Здесь ${acc} тоже хвалят.`
  if (verdict === 'criticize') return `А здесь ${acc} чаще ругают.`
  return `Здесь мнения ${about} расходятся.`
}

const share = ({ sharePos, mentions }) =>
  `Положительно об этом пишут в ${Math.round(sharePos * mentions)} из ${mentions} ${plural(mentions, OF_REVIEWS)}`

function Box({ children }) {
  const id = useId()
  return (
    <section aria-labelledby={id} className="flex gap-3 rounded-lg border border-line bg-surface px-4 py-3">
      <BookHeart size={20} className="mt-0.5 shrink-0 text-accent-text" aria-hidden />
      <div className="flex min-w-0 flex-col gap-2 text-sm leading-relaxed">
        <h2 id={id} className="font-sans text-sm font-semibold">
          Подойдёт ли вам
        </h2>
        {children}
      </div>
    </section>
  )
}

// «Подойдёт ли вам» (2.9): только вошедшим и только о книге, которую ещё не оценили и не скрыли.
// Это подсказка по отзывам, не прогноз: ни процентов совпадения, ни обещаний
export function FitHint({ book }) {
  const { user } = useAuth()
  const wanted = Boolean(user) && !book.my?.rating && !book.my?.hidden
  const { data } = useFit(book.id, { enabled: wanted })
  if (!wanted || !data) return null

  if (data.status === 'need_more') {
    const left = Math.max(1, NEEDED - data.likedBooks)
    return (
      <Box>
        <p className="text-muted">
          Чтобы сравнить эту книгу с вашими любимыми, {plural(left, NEED)} ещё {left} {plural(left, LIKED)} — поставьте 4 или 5 звёзд.
        </p>
      </Box>
    )
  }

  // аспект, которого фронтенд не знает, пропускаем: без падежа фразу не собрать
  const matches = data.status === 'ready' ? data.matches.filter((m) => ASPECTS[m.aspect]) : []
  const cautions = data.status === 'ready' ? data.cautions.filter((c) => ASPECTS[c.aspect]) : []
  if (!matches.length && !cautions.length) return null

  return (
    <Box>
      {matches.map((m) => (
        <div key={m.aspect}>
          <p>
            В ваших любимых книгах чаще хвалят {ASPECTS[m.aspect].acc} ({m.likedPraised} из {m.likedTotal}). {here(m.verdict, ASPECTS[m.aspect])}
          </p>
          <p className="text-xs text-muted">{share(m)}</p>
        </div>
      ))}
      {cautions.map((c) => (
        <div key={c.aspect} className="flex flex-col gap-1">
          <p className="flex gap-1.5">
            <TriangleAlert size={15} className="mt-1 shrink-0 text-critic" aria-hidden />
            <span>
              <span className="font-semibold text-critic">Обратите внимание:</span> здесь ругают {ASPECTS[c.aspect].acc}.
            </span>
          </p>
          {c.quoteNeg && (
            <blockquote lang="en" className="border-l-2 border-critic/50 pl-3 break-words text-ink/90 italic">
              “{c.quoteNeg}”
            </blockquote>
          )}
          <p className="text-xs text-muted">{share(c)}</p>
        </div>
      ))}
    </Box>
  )
}
