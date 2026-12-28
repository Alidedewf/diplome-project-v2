-- Отличительные функции (решения.md 2.9): список отзывов и фильтр «За что хвалят».
-- book_reviews — до 10 отзывов на книгу в порядке показа (rank), загрузка — scripts/load-reviews.js (заменяет таблицу
-- целиком). Имён и user_id нет
-- CreateTable
CREATE TABLE "book_reviews" (
    "book_id" VARCHAR(16) NOT NULL,
    "rank" SMALLINT NOT NULL,
    "rating" SMALLINT NOT NULL,
    "title" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "helpful" INTEGER NOT NULL,
    "verified" BOOLEAN NOT NULL,
    "date" DATE NOT NULL,

    CONSTRAINT "book_reviews_pkey" PRIMARY KEY ("book_id","rank")
);

-- AddForeignKey
ALTER TABLE "book_reviews" ADD CONSTRAINT "book_reviews_book_id_fkey" FOREIGN KEY ("book_id") REFERENCES "books"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- praise в /search и /books: книги, у которых аспект хвалят (частичный индекс — в schema.prisma не описывается)
CREATE INDEX "review_summary_items_praise_idx" ON "review_summary_items" ("aspect", "book_id") WHERE "kind" = 'aspect' AND "verdict" = 'praise';
