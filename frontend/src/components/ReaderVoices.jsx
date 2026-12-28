import { useId } from 'react'
import { useReviews } from '../api/queries.js'
import { ReviewList } from './ReviewList.jsx'
import { ReviewSummary } from './ReviewSummary.jsx'
import { hasSummary } from '../lib/summary.js'

// «Что говорят читатели» (2.6): сводка, под ней отзывы. Один заголовок на оба; нет ни того ни другого — блока нет
export function ReaderVoices({ book, className }) {
  const titleId = useId()
  const reviews = useReviews(book.id)
  const summary = hasSummary(book.reviewSummary)
  if (!summary && !reviews.data?.pages[0]?.total) return null

  return (
    <section aria-labelledby={titleId} className={className}>
      <h2 id={titleId} className="mb-4 text-xl font-semibold">
        Что говорят читатели
      </h2>
      <div className="flex flex-col gap-6">
        {summary && <ReviewSummary summary={book.reviewSummary} />}
        <ReviewList query={reviews} />
      </div>
    </section>
  )
}
