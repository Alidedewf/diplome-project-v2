// Отзывы на карточке книги (решения.md 2.6, 2.9): data/processed/reviews_top50.parquet (ML) → таблица book_reviews,
// до PER_BOOK отзывов на книгу. Файл: book_id, asin, rating, title, text, helpful_vote, verified, timestamp (мс), user_id —
// до 50 отзывов на книгу, отзывы одной книги разбросаны по всему файлу.
//
// Порядок показа (rank): внутри каждой звезды — по полезности, затем звёзды чередуются пропорционально их доле
// (место внутри звезды / число отзывов этой звезды). user_id не читается и не хранится; отзывы без текста пропускаются.
//
// Память: 9 млн строк и 2,8 ГБ текстов целиком не держим — сначала места по лёгким колонкам (номера строк файла,
// частями по хешу книги), затем тексты только выбранных строк потоково; DuckDB ограничен MEMORY_LIMIT, рабочая база
// и всё лишнее — во временной папке, после загрузки она удаляется.
// Таблица заменяется целиком в одной транзакции: COPY во временную таблицу, TRUNCATE + INSERT. Книги вне каталога
// пропускаются и считаются.
//
// Запуск из backend/:  npm run load:reviews [-- путь к parquet]
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'
import { DuckDBInstance } from '@duckdb/node-api'
import pg from 'pg'
import { from as copyFrom } from 'pg-copy-streams'
import { config, ROOT } from '../src/config.js'

const DEFAULT_FILE = path.join(ROOT, 'data/processed/reviews_top50.parquet')
export const PER_BOOK = 10
export const TEXT_MAX = 2000
const MEMORY_LIMIT = '700MB'
const PARTS = 8 // частей при расчёте мест
const sqlPath = (p) => `'${p.replaceAll('\\', '/').replaceAll("'", "''")}'`
const NEEDED = ['book_id', 'rating', 'title', 'text', 'helpful_vote', 'verified', 'timestamp']
const COLUMNS = ['book_id', 'rank', 'rating', 'title', 'text', 'helpful', 'verified', 'date']

const csv = (v) => `"${String(v).replaceAll('"', '""')}"`

// Разметка из отзывов Amazon: переносы <br />, HTML-теги оформления, метки видео, HTML-сущности; NUL PostgreSQL не принимает
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
export function cleanText(s) {
  return String(s ?? '')
    .replaceAll('\u0000', '')
    .replace(/<br\s*\/?>|<\/?(?:p|div|li|ul|ol|blockquote)\b[^<>]*>/gi, '\n')
    .replace(/<\/?(?:a|b|i|u|em|strong|span|font|img)\b[^<>]*>/gi, '') // только известные теги: «<grin>» — текст читателя
    .replace(/\[\[(?:VIDEOID|ASIN):[^\]]*\]\]/g, '')
    .replace(/&(#\d{1,6}|amp|lt|gt|quot|apos|nbsp);/g, (all, e) => {
      if (e[0] !== '#') return ENTITIES[e]
      const code = Number(e.slice(1))
      return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : all
    })
    .trim()
}

// Не длиннее TEXT_MAX символов: по границе слова, с «…»
export function cutText(text, max = TEXT_MAX) {
  if (text.length <= max) return text
  const head = text.slice(0, max)
  // Обрез пришёлся на конец слова — берём всё, иначе отбрасываем начатое слово (без пробелов — режем посреди)
  const cut = /\s/.test(text[max - 1]) || /\s/.test(text[max] ?? ' ') ? head.slice(0, max - 1) : head.slice(0, max - 1).replace(/\s+\S*$/, '')
  return cut.replace(/[\uD800-\uDBFF]$/, '').trimEnd() + '…'
}

// Строки таблицы в порядке COLUMNS, пачками CSV для COPY. Без базы — можно проверить отдельно.
// stats.rows — строк в файле, stats.picked — отобрано (до PER_BOOK на книгу)
export async function* reviewCsv(file, { onRows = () => {}, stats = {}, log = () => {} } = {}) {
  const temp = mkdtempSync(path.join(tmpdir(), 'bookmind-reviews-'))
  let instance, duck
  try {
    instance = await DuckDBInstance.create(path.join(temp, 'work.duckdb'), {
      memory_limit: MEMORY_LIMIT, temp_directory: temp.replaceAll('\\', '/'), threads: '2', preserve_insertion_order: 'false',
    })
    duck = await instance.connect()
    const source = `read_parquet(${sqlPath(file)}, file_row_number = true)`
    const present = (await duck.runAndReadAll(`DESCRIBE SELECT * FROM ${source}`)).getRowObjects().map((c) => c.column_name)
    const missing = NEEDED.filter((c) => !present.includes(c))
    if (missing.length) throw new Error(`В файле нет колонок: ${missing.join(', ')} (есть: ${present.join(', ')})`)
    stats.rows = Number((await duck.runAndReadAll(`SELECT count(*) FROM read_parquet(${sqlPath(file)})`)).getRows()[0][0])

    log(`Места отзывов: ${stats.rows.toLocaleString('ru-RU')} строк…`)
    // Лёгкие колонки — один проход по файлу в таблицу на диске (рабочая база во временной папке), дальше места считаются
    // частями по хешу книги: окно по всем строкам сразу в MEMORY_LIMIT не помещается
    await duck.run(`
      CREATE TABLE light AS
      SELECT book_id, rating, coalesce(helpful_vote, 0) AS helpful, timestamp AS ts, file_row_number AS rn
      FROM ${source}
      WHERE book_id IS NOT NULL AND rating BETWEEN 1 AND 5 AND timestamp IS NOT NULL AND length(trim(text)) > 0`)
    log('Лёгкие колонки прочитаны')
    await duck.run('CREATE TABLE picked (rn BIGINT, book_id VARCHAR, rank INTEGER)')
    for (let part = 0; part < PARTS; part++) {
      await duck.run(`
        INSERT INTO picked
        WITH stars AS (
          SELECT book_id, rating, rn,
            row_number() OVER (PARTITION BY book_id, rating ORDER BY helpful DESC, ts DESC, rn) AS star_pos,
            count(*) OVER (PARTITION BY book_id, rating) AS star_n
          FROM light WHERE hash(book_id) % ${PARTS} = ${part}
        ),
        ranked AS (
          SELECT book_id, rn, row_number() OVER (
            PARTITION BY book_id ORDER BY star_pos::DOUBLE / star_n, star_n DESC, rating DESC, star_pos) AS rank
          FROM stars
        )
        SELECT rn, book_id, rank FROM ranked WHERE rank <= ${PER_BOOK}`)
    }
    await duck.run('DROP TABLE light')
    stats.picked = Number((await duck.runAndReadAll('SELECT count(*) FROM picked')).getRows()[0][0])
    log(`Отобрано ${stats.picked.toLocaleString('ru-RU')} отзывов, читаем тексты…`)

    // left(…) — с запасом: обрезка по словам — в cutText
    const result = await duck.stream(`
      SELECT p.book_id, p.rank, r.rating::INTEGER, left(r.title, 500), left(r.text, ${TEXT_MAX * 3}),
        greatest(coalesce(r.helpful_vote, 0), 0)::INTEGER, coalesce(r.verified, false), strftime(epoch_ms(r.timestamp), '%Y-%m-%d')
      FROM ${source} r JOIN picked p ON p.rn = r.file_row_number`)
    for await (const rows of result.yieldRowsJs()) {
      let chunk = ''
      for (const [book, rank, rating, title, text, helpful, verified, date] of rows) {
        chunk += [book, rank, rating, cleanText(title), cutText(cleanText(text)), helpful, verified, date].map(csv).join(',') + '\n'
      }
      onRows(rows.length)
      yield chunk
    }
  } finally {
    duck?.closeSync()
    instance?.closeSync?.()
    rmSync(temp, { recursive: true, force: true })
  }
}

export async function loadReviews({ file = DEFAULT_FILE, databaseUrl = config.databaseUrl, log = console.log } = {}) {
  const started = performance.now()
  const seconds = () => ((performance.now() - started) / 1000).toFixed(1)
  log(`Файл: ${file}`)
  const stats = {}
  let sent = 0
  // Колонки проверяются и места считаются до подключения к базе: первая пачка читается заранее
  const chunks = reviewCsv(file, {
    stats,
    log: (m) => log(`  ${m} — ${seconds()} с`),
    onRows: (n) => {
      sent += n
      if (sent % 500_000 < n) log(`  передано ${sent.toLocaleString('ru-RU')} отзывов — ${seconds()} с`)
    },
  })
  const first = await chunks.next()
  async function* all() {
    if (!first.done) yield first.value
    yield* chunks
  }

  const db = new pg.Client({ connectionString: databaseUrl })
  try {
    await db.connect()
    await db.query('BEGIN')
    await db.query(`SET LOCAL work_mem = '128MB'`)
    await db.query(`CREATE TEMP TABLE review_stage (book_id text, rank int, rating int, title text, text text, helpful int,
      verified boolean, date date) ON COMMIT DROP`)
    await pipeline(
      Readable.from(all()),
      db.query(copyFrom(`COPY review_stage (${COLUMNS.join(', ')}) FROM STDIN WITH (FORMAT csv)`)),
    )

    const { rows: [counts] } = await db.query(`
      SELECT count(DISTINCT s.book_id)::int AS total, count(DISTINCT b.id)::int AS books
      FROM review_stage s LEFT JOIN books b ON b.id = s.book_id`)
    await db.query('TRUNCATE book_reviews')
    const { rowCount: reviews } = await db.query(`
      INSERT INTO book_reviews (${COLUMNS.join(', ')})
      SELECT ${COLUMNS.map((c) => `s.${c}`).join(', ')} FROM review_stage s JOIN books b ON b.id = s.book_id
      ORDER BY s.book_id, s.rank`)
    await db.query('COMMIT')
    const result = { rows: stats.rows, books: counts.books, reviews, skippedBooks: counts.total - counts.books }
    log(`Записано: ${result.books.toLocaleString('ru-RU')} книг, ${reviews.toLocaleString('ru-RU')} отзывов; `
      + `книг вне каталога пропущено: ${result.skippedBooks.toLocaleString('ru-RU')} — ${seconds()} с`)
    await db.query('ANALYZE book_reviews')
    return result
  } catch (err) {
    await db.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    await chunks.return() // закрыть DuckDB и убрать временную папку, если чтение оборвалось
    await db.end().catch(() => {})
  }
}

if (import.meta.main) {
  loadReviews({ file: process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_FILE }).catch((err) => {
    console.error(err)
    process.exit(1)
  })
}
