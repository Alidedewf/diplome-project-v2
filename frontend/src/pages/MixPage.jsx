import { Merge, SearchX, X } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { useBooksById, useMix } from '../api/queries.js'
import { BookAutocomplete } from '../components/BookAutocomplete.jsx'
import { BookCard, BookCardSkeleton } from '../components/BookCard.jsx'
import { BookCover } from '../components/BookCover.jsx'
import { Button } from '../components/Button.jsx'
import { bookNames } from '../lib/bookNames.js'
import { shortTitle } from '../lib/format.js'
import { useReader } from '../lib/useBookNames.js'

const MAX_BOOKS = 3
const TEXT_LIMIT = 200
const GRID = 'grid grid-cols-2 gap-x-4 gap-y-8 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6'

// Готовые пары для пустой страницы (книги из каталога)
const EXAMPLES = [
  { books: ['0441172717', '0062316095'], label: '«Дюна» и «Sapiens»' },
  { books: ['B006LSZECO', '0439023521'], label: '«Исчезнувшая» и «Голодные игры»' },
  { books: ['0307887448', '0374533555'], label: '«Первому игроку приготовиться» и «Думай медленно… решай быстро»' },
]

// Состояние страницы — в адресе, чтобы ссылкой можно было поделиться: books=a,b&weights=60,40&text=…
function readParams(params) {
  const books = [...new Set((params.get('books') ?? '').split(',').filter(Boolean))].slice(0, MAX_BOOKS)
  const raw = (params.get('weights') ?? '').split(',').map(Number)
  // веса — только для двух книг: у трёх ползунка нет, поровну
  const weights = books.length === 2 && raw.length === 2 && raw.every((w) => Number.isInteger(w) && w >= 1 && w <= 100) ? raw : undefined
  return { books, weights, text: (params.get('text') ?? '').trim().slice(0, TEXT_LIMIT) }
}

function writeParams({ books, weights, text }) {
  const next = new URLSearchParams()
  if (books.length) next.set('books', books.join(','))
  if (books.length === 2 && weights && weights[0] !== weights[1]) next.set('weights', weights.join(','))
  if (text) next.set('text', text)
  return next
}

// Ползунок: пока тянут, меняется только подпись; в адрес (и в запрос) значение уходит после паузы
function Balance({ second, names, onCommit }) {
  const id = useId()
  const [draft, setDraft] = useState({ base: second, value: second })
  // адрес сменился не ползунком (ссылка, «назад») — берём его значение
  if (draft.base !== second) setDraft({ base: second, value: second })
  const value = draft.value
  const timer = useRef(null)
  useEffect(() => () => clearTimeout(timer.current), [])

  const onChange = (e) => {
    const next = Number(e.target.value)
    setDraft({ base: second, value: next })
    clearTimeout(timer.current)
    timer.current = setTimeout(() => onCommit(next), 350)
  }
  const summary = value === 50 ? 'Поровну от обеих книг' : `Ближе к книге «${names[value > 50 ? 1 : 0]}»`

  return (
    <div className="flex flex-col gap-2">
      <label htmlFor={id} className="text-sm font-medium">
        К какой книге ближе
      </label>
      <input
        id={id}
        type="range"
        min={10}
        max={90}
        step={10}
        value={value}
        onChange={onChange}
        aria-valuetext={summary}
        className="h-6 w-full accent-accent"
      />
      <div className="flex justify-between gap-4 text-xs text-muted" aria-hidden>
        <span className="line-clamp-2">← {names[0]}</span>
        <span className="line-clamp-2 text-right">{names[1]} →</span>
      </div>
      <p className="text-sm text-muted">{summary}</p>
    </div>
  )
}

function SeedSlot({ query, onRemove }) {
  const reader = useReader()
  const book = query.data
  const names = book && bookNames(book, reader)
  return (
    <li className="flex min-w-0 items-center gap-3 rounded-lg border border-line bg-surface p-2.5">
      {book ? <BookCover book={book} eager className="w-12 shrink-0" /> : <span className="aspect-[2/3] w-12 shrink-0 rounded-cover bg-surface-2" />}
      <div className="min-w-0 flex-1">
        {book ? (
          <>
            <Link to={`/book/${book.id}`} lang={names.titleLang} className="line-clamp-2 text-sm font-medium hover:underline">
              {names.title}
            </Link>
            <p lang={names.authorLang} className="line-clamp-1 text-xs text-muted">
              {names.author}
            </p>
          </>
        ) : (
          <p className="text-sm text-muted">{query.error ? (query.error.status === 404 ? 'Такой книги нет в каталоге' : query.error.message) : 'Загрузка…'}</p>
        )}
      </div>
      <Button variant="ghost" size="icon" className="size-8" aria-label={`Убрать книгу${names ? ` «${names.title}»` : ''}`} onClick={onRemove}>
        <X size={16} aria-hidden />
      </Button>
    </li>
  )
}

// Поле пожелания; в адрес уходит по Enter или кнопкой
function Wish({ initial, onSubmit }) {
  const id = useId()
  const [value, setValue] = useState(initial)
  return (
    <form
      className="flex flex-col gap-1.5"
      onSubmit={(e) => {
        e.preventDefault()
        onSubmit(value.trim())
      }}
    >
      <label htmlFor={id} className="text-sm font-medium">
        Пожелание словами <span className="font-normal text-muted">— необязательно; с ним хватит и одной книги</span>
      </label>
      <div className="flex flex-col gap-2 sm:flex-row">
        <input
          id={id}
          type="text"
          value={value}
          maxLength={TEXT_LIMIT}
          onChange={(e) => setValue(e.target.value)}
          placeholder="Например: только про космос"
          className="h-10 w-full min-w-0 rounded-lg border border-line bg-surface px-3 text-sm outline-none placeholder:text-muted focus:border-accent"
        />
        <Button as="button" type="submit" variant="primary">
          Учесть
        </Button>
      </div>
    </form>
  )
}

function Results({ mix, caption }) {
  if (mix.error) {
    const { code, status, message } = mix.error
    return (
      <p role="alert" className="rounded-lg border border-line bg-surface px-4 py-3 text-sm">
        {code === 'no_vector'
          ? 'Одну из этих книг пока не с чем сравнивать: для неё не хватает описания. Замените её другой.'
          : status === 404
            ? 'Одной из книг нет в каталоге. Уберите её и выберите другую.'
            : `Не удалось смешать книги. ${message}`}
      </p>
    )
  }
  if (mix.isPending) {
    return (
      <div className={GRID} aria-busy>
        {Array.from({ length: 6 }, (_, i) => (
          <BookCardSkeleton key={i} />
        ))}
      </div>
    )
  }
  const { items } = mix.data
  if (!items.length) {
    return (
      <div className="flex flex-col items-center gap-3 py-10 text-center text-muted">
        <SearchX size={28} aria-hidden />
        <p>На пересечении ничего не нашлось — попробуйте другие книги или уберите пожелание.</p>
      </div>
    )
  }
  return (
    <ul className={GRID} style={{ opacity: mix.isPlaceholderData ? 0.6 : 1 }} aria-busy={mix.isFetching}>
      {items.map(({ book, closest }) => (
        <li key={book.id} className="flex min-w-0 flex-col gap-2">
          <BookCard book={book} />
          <p className="line-clamp-3 text-xs leading-snug text-smart-text">{caption(closest)}</p>
        </li>
      ))}
    </ul>
  )
}

export function MixPage() {
  const reader = useReader()
  const [params, setParams] = useSearchParams()
  const state = readParams(params)
  const { books, weights, text } = state
  const [notice, setNotice] = useState('')

  const seeds = useBooksById(books)
  const ready = books.length >= 2 || (books.length === 1 && Boolean(text))
  const mix = useMix(state, { enabled: ready })
  const titles = seeds.map((q) => (q.data ? shortTitle(bookNames(q.data, reader).title) : ''))

  const update = (patch) => {
    setNotice('')
    setParams(writeParams({ ...state, ...patch }), { replace: true })
  }
  const add = (book) => {
    if (books.includes(book.id)) return setNotice('Эта книга уже выбрана.')
    update({ books: [...books, book.id], weights: undefined })
  }

  const caption = (closest) => {
    if (closest === 'text') return 'Ближе к вашему описанию'
    if (closest === 'all') return books.length === 1 ? 'Поровну от книги и описания' : 'Поровну от каждой'
    const seed = mix.data.seeds.find((s) => s.id === closest)
    return seed ? `Ближе к книге «${shortTitle(bookNames(seed, reader).title)}»` : null
  }

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-2">
        <h1 className="text-2xl font-semibold sm:text-3xl">Смешать книги</h1>
        <p className="max-w-xl text-muted">Выберите две или три книги — покажем те, что находятся между ними по содержанию.</p>
      </header>

      <section aria-label="Что смешиваем" className="flex max-w-2xl flex-col gap-5">
        {books.length > 0 && (
          <ul className="grid gap-3 sm:grid-cols-2" aria-label="Выбранные книги">
            {books.map((id, i) => (
              <SeedSlot key={id} query={seeds[i]} onRemove={() => update({ books: books.filter((b) => b !== id), weights: undefined })} />
            ))}
          </ul>
        )}

        {books.length < MAX_BOOKS && (
          <div className="flex flex-col gap-1.5">
            <p className="text-sm font-medium" aria-hidden>
              {books.length === 0 ? 'Первая книга' : books.length === 1 ? 'Вторая книга' : 'Третья книга — по желанию'}
            </p>
            <BookAutocomplete label="Добавить книгу для смешения" placeholder="Название или автор" clearOnSelect onSelect={add} />
          </div>
        )}
        <p role="status" className="text-sm text-muted empty:hidden">
          {notice}
        </p>

        {books.length === 2 && titles.every(Boolean) && (
          <Balance second={weights ? weights[1] : 50} names={titles} onCommit={(v) => update({ weights: [100 - v, v] })} />
        )}

        <Wish key={text} initial={text} onSubmit={(value) => update({ text: value })} />
      </section>

      {ready ? (
        <section aria-label="Результат" aria-live="polite" className="flex flex-col gap-4">
          <h2 className="text-xl font-semibold">Что получилось</h2>
          {text && mix.data && !mix.data.textUsed && !mix.error && !mix.isPlaceholderData && (
            <p className="rounded-lg bg-smart-soft px-4 py-3 text-sm">
              Пожелание сейчас учесть не удалось — показываем подборку только по книгам.
            </p>
          )}
          <Results mix={mix} caption={caption} />
        </section>
      ) : books.length === 0 ? (
        <section aria-label="Примеры" className="flex flex-col items-start gap-3">
          <p className="flex items-center gap-2 text-sm text-muted">
            <Merge size={16} aria-hidden /> Или начните с примера:
          </p>
          <ul className="flex flex-col items-start gap-2">
            {EXAMPLES.map((example) => (
              <li key={example.label}>
                {/* своя кнопка, а не Button: длинная подпись должна переноситься */}
                <button
                  type="button"
                  className="rounded-lg border border-line bg-surface px-4 py-2 text-left text-sm font-medium transition-colors hover:border-muted/50"
                  onClick={() => update({ books: example.books })}
                >
                  {example.label}
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : (
        <p className="text-sm text-muted">Добавьте вторую книгу или напишите пожелание словами.</p>
      )}
    </div>
  )
}
