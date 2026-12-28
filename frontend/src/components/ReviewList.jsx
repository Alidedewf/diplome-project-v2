import { BadgeCheck } from 'lucide-react'
import { useId, useState } from 'react'
import { cn, formatDate, plural } from '../lib/format.js'
import { Button } from './Button.jsx'
import { RatingStars } from './RatingStars.jsx'
import { Spinner } from './Spinner.jsx'

const PEOPLE = { one: 'человек счёл', few: 'человека сочли', many: 'человек сочли' }

// длиннее — сворачиваем до 5 строк
const LONG = 320

function Review({ review }) {
  const { rating, title, text, verified, helpful, date } = review
  const [open, setOpen] = useState(false)
  const id = useId()
  const long = text.length > LONG || text.split('\n').length > 5
  return (
    <li className="flex flex-col items-start gap-2 py-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <RatingStars value={rating} size={14} />
        {date && (
          <time dateTime={date} className="text-xs text-muted">
            {formatDate(date)}
          </time>
        )}
        {verified && (
          <span className="flex items-center gap-1 text-xs text-accent-text">
            <BadgeCheck size={13} aria-hidden /> Подтверждённая покупка
          </span>
        )}
      </div>
      {title && (
        <h3 lang="en" className="text-sm font-semibold break-words">
          {title}
        </h3>
      )}
      <p id={id} lang="en" className={cn('max-w-prose text-sm leading-relaxed break-words whitespace-pre-line text-ink/90', long && !open && 'line-clamp-5')}>
        {text}
      </p>
      {long && (
        <button type="button" aria-expanded={open} aria-controls={id} className="text-sm font-medium text-accent-text hover:underline" onClick={() => setOpen(!open)}>
          {open ? 'Свернуть' : 'Читать дальше'}
        </button>
      )}
      {helpful > 0 && (
        <p className="text-xs text-muted">
          {helpful} {plural(helpful, PEOPLE)} отзыв полезным
        </p>
      )}
    </li>
  )
}

// query — результат useReviews
export function ReviewList({ query }) {
  const items = query.data?.pages.flatMap((p) => p.items) ?? []
  if (!items.length) return null
  return (
    <div className="flex flex-col items-start gap-3">
      <ul aria-label="Отзывы читателей" className="w-full divide-y divide-line border-y border-line">
        {items.map((review, i) => (
          <Review key={i} review={review} />
        ))}
      </ul>
      {query.isFetchNextPageError && (
        <p role="alert" className="text-sm text-muted">
          Не удалось загрузить отзывы. {query.error.message}
        </p>
      )}
      {query.hasNextPage &&
        (query.isFetchingNextPage ? (
          <Spinner />
        ) : (
          <Button onClick={() => query.fetchNextPage()}>Показать ещё</Button>
        ))}
    </div>
  )
}
