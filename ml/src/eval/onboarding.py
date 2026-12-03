"""Симуляция онбординга — эксперимент E4 (решения.md 3.4, 3.7).

Пользователи теста притворяются новичками: темы шага 1 — их самые частые разделы до 2022 года, ответы на книги раундов —
по их оценкам до 2022 (4–5 — «Нравится», 1–3 — «Не моё», нет оценки — «Не читал»). Три стратегии выбора книг:
популярные / разнообразные (кластеры e5 внутри тем) / адаптивная — как на сайте (backend/src/services/recommender.js,
getOnboardingRound: разведка подразделов + половина похожих на понравившиеся с раунда 2). После каждого раунда — лента
из ответов через тот же fold-in, что в сервисе (serve.recommender.Recommender, сборка e3-0.2-2022-01-01 = финал E3),
поверх — правило сайта «не больше 2 книг автора». Проверка — оценки 4–5 в тесте.

Сохраняет в models/experiments/e4/<tag>/: reco.parquet (strategy, round, user_id, item_id, rank), answers.parquet
(strategy, round, user_id, item_id, answer), users.npy. Метрики и рисунок — ноутбук 10_onboarding.ipynb.

    uv run python src/eval/onboarding.py --users 2000                                  # все → e4/all
    uv run python src/eval/onboarding.py --users 1000 --min-ratings 20 --tag active    # активные → e4/active
"""

import argparse
import math
import re
import sys
import time
import warnings
from pathlib import Path

import numpy as np
import pandas as pd
from rectools import Columns
from sklearn.cluster import KMeans

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
warnings.filterwarnings("ignore")
from cf.models import SEED
from content.embeddings import load_books
from eval.data import HIT_RATING, MIN_TRAIN_RATINGS, load_ratings, subsample_users, time_split
from eval.metrics import eval_users
from serve.recommender import Recommender

U, I = Columns.User, Columns.Item
ROOT = Path(__file__).resolve().parents[3]
BUILD = ROOT / "models" / "serve" / "e3-0.2-2022-01-01"
OUT = ROOT / "models" / "experiments" / "e4"

ROUND_SIZE = 12          # как на сайте (ONBOARDING_ROUND_SIZE)
MAX_ROUNDS = 3           # ONBOARDING_MAX_ROUNDS
STOP_LIKES = 5           # ONBOARDING_STOP_LIKES
N_TOPICS = 3             # тем на шаге 1
POPULAR_POOL = 200       # разведка — из стольких самых популярных книг темы (как на сайте)
CLUSTERS = 12            # кластеров e5 на тему (2-я стратегия)
CLUSTER_MIN_RATINGS = 20
KNN_MIN_RATINGS = 6      # на сайте 30 оценок за всё время; в подвыборке 20% — 30 × 0,2
KNN_MIN_NEIGHBOURS = 5
FRANCHISE_MAX = 2
SIMILAR_CANDIDATES = 100
POPULARITY_WEIGHT = 0.004
FEED_N = 100             # как бэкенд (ML_FEED_N)
STRATEGIES = ("popular", "diverse", "adaptive")
STOP_WORDS = {"the", "a", "an", "and", "of", "to", "in", "on", "for", "with", "how", "what", "where", "why", "my", "your"}


def words(text: str) -> list[str]:
    return re.findall(r"[\w']+", text.lower())


def round_robin(queues: list[list[str]], limit: int, taken: set[str]) -> list[str]:
    """По очереди из каждой очереди, без повторов (roundRobin сайта)."""
    out, i = [], 0
    while len(out) < limit and any(i < len(q) for q in queues):
        for q in queues:
            if i < len(q) and q[i] not in taken and len(out) < limit:
                taken.add(q[i])
                out.append(q[i])
        i += 1
    return out


class Catalog:
    """Книги, из которых онбординг выбирает: известные на дату (allowed сборки), с автором, разделом и ≥ 5 оценками до
    даты (правило кандидатов); популярность — число оценок до даты."""

    def __init__(self, rec: Recommender):
        books = load_books(["parent_asin", "title", "author", "onboarding_section", "cat3"])
        books["parent_asin"] = books["parent_asin"].astype(str)
        assert (books["parent_asin"].to_numpy() == rec.ids_all).all()
        n = rec.stats[0]["i_n"].reindex(books["parent_asin"]).fillna(0).to_numpy()
        ok = rec.allowed & books["author"].notna().to_numpy() & books["onboarding_section"].notna().to_numpy() \
            & (n >= MIN_TRAIN_RATINGS)
        self.rec = rec
        self.row = pd.Series(np.arange(len(books)), index=books["parent_asin"])   # id → строка каталога
        self.n = pd.Series(n, index=books["parent_asin"])
        b = books[ok].assign(n=n[ok]).sort_values("n", ascending=False, kind="stable")
        self.books = b.set_index("parent_asin")
        self.pool = set(self.books.index)
        self.by_section = {s: g.index.to_list() for s, g in self.books.groupby("onboarding_section", sort=False)}
        self.section_of = self.books["onboarding_section"]
        self.sub_of = self.books["cat3"].fillna("—")
        self.author_of = self.books["author"]
        self.title_of = self.books["title"]
        nb = pd.read_parquet(BUILD / "item_neighbors.parquet")
        nb = nb[nb["neighbor_id"].isin(self.pool)].sort_values(["book_id", "score"], ascending=[True, False])
        self.neighbours = nb.groupby("book_id")["neighbor_id"].apply(list).to_dict()
        # e5 по книгам пула (нормированы при выгрузке)
        self.pool_ids = np.array(self.books.index)
        self.pool_vec = rec.E5[self.row[self.pool_ids].to_numpy()]
        self.pool_boost = POPULARITY_WEIGHT * np.log1p(self.books["n"].to_numpy())
        self.clusters = self._clusters()

    def _clusters(self) -> dict[str, list[list[str]]]:
        """Кластеры e5 внутри каждой темы: [кластер → книги по популярности], кластеры — по популярности первой книги."""
        out = {}
        for s, ids in self.by_section.items():
            ids = [i for i in ids if self.n[i] >= CLUSTER_MIN_RATINGS]
            if len(ids) < CLUSTERS:
                out[s] = [[i] for i in ids]
                continue
            X = self.rec.E5[self.row[ids].to_numpy()]
            lab = KMeans(CLUSTERS, n_init=4, random_state=SEED).fit_predict(X)
            groups = [[i for i, l in zip(ids, lab) if l == c] for c in range(CLUSTERS)]   # ids уже по популярности
            out[s] = sorted([g for g in groups if g], key=lambda g: -self.n[g[0]])
        return out

    # ——— «Похожие» как на сайте (similarTo для книги Amazon) ———

    def diversify(self, seed: str, books: list[str], limit: int) -> list[str]:
        key = " ".join([w for w in words(self.title_of.get(seed, "")) if w not in STOP_WORDS][:2])
        author = self.author_of.get(seed)
        afull = " ".join(words(author)) if isinstance(author, str) else ""
        def franchise(b):
            t = " " + " ".join(words(self.title_of[b])) + " "
            return (author is not None and self.author_of[b] == author) or (len(key) >= 4 and f" {key} " in t) \
                or (" " in afull and f" {afull} " in t)
        out, fr, per_author, seen = [], 0, {}, set()
        for b in books:
            if b in seen or b == seed:
                continue
            seen.add(b)
            if franchise(b):
                if fr >= FRANCHISE_MAX:
                    continue
                fr += 1
            a = self.author_of[b]
            if per_author.get(a, 0) >= 2:
                continue
            per_author[a] = per_author.get(a, 0) + 1
            out.append(b)
        return out[:limit]

    def similar(self, seed: str, limit: int, skip: set[str]) -> list[str]:
        knn = []
        if self.n.get(seed, 0) >= KNN_MIN_RATINGS:
            nb = [b for b in self.neighbours.get(seed, []) if b not in skip]
            if len(nb) >= KNN_MIN_NEIGHBOURS:
                knn = self.diversify(seed, nb, limit)
        if len(knn) >= limit:
            return knn
        r = self.row.get(seed)
        if r is None:
            return knn
        sim = self.pool_vec @ self.rec.E5[r] + self.pool_boost
        top = np.argpartition(-sim, SIMILAR_CANDIDATES + len(skip))[: SIMILAR_CANDIDATES + len(skip)]
        top = top[np.argsort(-sim[top], kind="stable")]
        vec = [b for b in self.pool_ids[top] if b not in skip][:SIMILAR_CANDIDATES]
        return self.diversify(seed, knn + vec, limit)


def topics_of(hist: pd.DataFrame, cat: Catalog) -> list[str]:
    """До N_TOPICS самых частых разделов в истории (при равенстве — более свежие)."""
    s = hist.assign(sec=cat.section_of.reindex(hist[I]).to_numpy()).dropna(subset=["sec"])
    if s.empty:
        return []
    g = s.groupby("sec").agg(n=(I, "size"), last=(Columns.Datetime, "max")).sort_values(["n", "last"], ascending=False)
    return g.index[:N_TOPICS].to_list()


# ——— Стратегии: следующий раунд по показанному и ответам ———

def popular_round(cat, topics, shown, answers):
    taken, authors, out = set(shown), set(), []
    queues = [iter(cat.by_section[t]) for t in topics]
    while len(out) < ROUND_SIZE and queues:
        for q in list(queues):
            for b in q:
                if b not in taken and cat.author_of[b] not in authors:
                    taken.add(b); authors.add(cat.author_of[b]); out.append(b)
                    break
            else:
                queues.remove(q)
            if len(out) >= ROUND_SIZE:
                break
    return out


def diverse_round(cat, topics, shown, answers):
    # Очередь темы: первые книги всех кластеров, затем вторые и т. д.; темы по очереди
    queues = []
    for t in topics:
        cl = cat.clusters.get(t, [])
        depth = max((len(c) for c in cl), default=0)
        queues.append([c[d] for d in range(depth) for c in cl if d < len(c)])
    return round_robin(queues, ROUND_SIZE, set(shown))


def explore(cat, sections, exclude, skip_subs, limit):
    """exploreSections сайта: самая популярная книга каждого непоказанного подраздела, темы по очереди; затем добор
    остальными популярными (не больше одной книги автора)."""
    fresh, rest, used = [], [], set(skip_subs)
    for s in sections:
        f, r = [], []
        for b in [b for b in cat.by_section.get(s, [])[: POPULAR_POOL + len(exclude)] if b not in exclude][:POPULAR_POOL]:
            key = (s, cat.sub_of[b])
            (r if key in used else f).append(b)
            used.add(key)
        fresh.append(f)
        seen_a = set()
        rest.append([b for b in r if not (cat.author_of[b] in seen_a or seen_a.add(cat.author_of[b]))])
    taken = set()
    picked = round_robin(fresh, limit, taken)
    return picked + round_robin(rest, limit - len(picked), taken)


def adaptive_round(cat, topics, shown, answers):
    exclude = set(shown)
    liked = [b for b, a in answers.items() if a == "like"]
    exploit = []
    if liked:
        per_seed = math.ceil(ROUND_SIZE / 2 / len(liked))
        taken = set()
        for seed in liked:
            for b in cat.similar(seed, per_seed, exclude):
                if b not in taken:
                    taken.add(b); exploit.append(b)
    exploit = exploit[: ROUND_SIZE // 2]
    round_no = 1 + (len(shown) > 0)
    skip_subs = {(cat.section_of[b], cat.sub_of[b]) for b in shown if b in cat.section_of.index} if round_no > 1 else set()
    rest = explore(cat, topics, exclude | set(exploit), skip_subs, ROUND_SIZE - len(exploit))
    return exploit + rest


ROUNDS = {"popular": popular_round, "diverse": diverse_round, "adaptive": adaptive_round}


def answer(rating: int | None) -> str:
    if rating is None:
        return "unread"
    return "like" if rating >= HIT_RATING else "dislike"


def simulate(cat, strategy, topics, ratings: dict[str, int]) -> list[dict[str, str]]:
    """Ответы после каждого раунда 1..MAX_ROUNDS (накопительно; после остановки — те же)."""
    shown, answers, out = [], {}, []
    for r in range(1, MAX_ROUNDS + 1):
        likes = sum(a == "like" for a in answers.values())
        if likes < STOP_LIKES and topics:
            books = ROUNDS[strategy](cat, topics, shown, answers)
            for b in books:
                answers[b] = answer(ratings.get(b))
            shown += books
        out.append(dict(answers))
    return out


def feed(rec, cat, topics, answers: dict[str, str], cutoff, cache) -> list[str]:
    """Лента «Для вас» из ответов: like / dislike — события (порядок ответов = время), «Не читал» — нет. Ни одного
    «Нравится» — популярное в темах (на сайте — то же при 204). Поверх — не больше 2 книг автора."""
    key = tuple(sorted(answers.items())) + tuple(topics)
    if key in cache:
        return cache[key]
    order = list(answers.items())
    events = [{"bookId": b, "kind": a, "at": (cutoff - pd.Timedelta(minutes=len(order) - k)).isoformat()}
              for k, (b, a) in enumerate(order) if a in ("like", "dislike")]
    out = rec.recommend(events, n=FEED_N, explain=0) if any(e["kind"] == "like" for e in events) else None
    if out is not None:
        items = [x["bookId"] for x in out["items"]]
    else:
        items = popular_round(cat, topics, list(answers), {}) + [b for b in cat.books.index[:200] if b not in answers]
    res, per = [], {}
    for b in items:
        a = rec.author.get(b)
        if isinstance(a, str):
            if per.get(a, 0) >= 2:
                continue
            per[a] = per.get(a, 0) + 1
        res.append(b)
        if len(res) == 10:
            break
    cache[key] = res
    return res


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--users", type=int, default=2000)
    ap.add_argument("--min-ratings", type=int, default=0, help="только пользователи с ≥ стольких оценок до даты")
    ap.add_argument("--tag", type=str, default="all", help="подпапка результатов: all / active")
    a = ap.parse_args()
    out_dir = OUT / a.tag
    sys.stdout.reconfigure(encoding="utf-8")
    t0 = time.time()

    rec = Recommender(BUILD)
    cutoff = rec.cutoff
    r = load_ratings()
    sub = subsample_users(r, rec.meta["frac"], seed=SEED)
    del r
    train, val, test = time_split(sub, val_start=cutoff - pd.DateOffset(years=1), test_start=cutoff)
    train_full = pd.concat([train, val])
    users = eval_users(train_full, test)
    if a.min_ratings:
        n = train_full[U].astype(str).value_counts()
        users = np.intersect1d(users, n.index[n >= a.min_ratings].to_numpy())
    users = np.sort(np.random.default_rng(SEED).choice(users, min(a.users, len(users)), replace=False))
    hist = train_full[train_full[U].astype(str).isin(set(users))].assign(**{U: lambda d: d[U].astype(str),
                                                                             I: lambda d: d[I].astype(str)})
    hist_by = dict(tuple(hist.groupby(U)))
    cat = Catalog(rec)
    print(f"Пользователей: {len(users):,}; пул онбординга: {len(cat.pool):,} книг; подготовка {time.time() - t0:.0f} с",
          flush=True)

    reco_rows, ans_rows, cache = [], [], {}
    for k, u in enumerate(users):
        h = hist_by[u]
        topics = topics_of(h, cat)
        ratings = dict(zip(h[I], h["rating"].astype(int)))
        for s in STRATEGIES:
            for rnd, answers in enumerate(simulate(cat, s, topics, ratings), start=1):
                for b, ans in answers.items():
                    ans_rows.append((s, rnd, u, b, ans))
                reco_rows += [(s, rnd, u, b, j + 1) for j, b in enumerate(feed(rec, cat, topics, answers, cutoff, cache))]
        # Точки отсчёта: без онбординга (популярное в темах) и вся история до даты
        reco_rows += [("none", 0, u, b, j + 1) for j, b in enumerate(feed(rec, cat, topics, {}, cutoff, cache))]
        last = h.sort_values(Columns.Datetime, kind="stable").tail(300)
        ev = [{"bookId": b, "kind": "rating", "value": int(v), "at": t.isoformat()}
              for b, v, t in zip(last[I], last["rating"], last[Columns.Datetime])]
        out = rec.recommend(ev, n=FEED_N, explain=0)
        items, per = [], {}
        for x in (out["items"] if out else []):
            au = rec.author.get(x["bookId"])
            if isinstance(au, str) and per.get(au, 0) >= 2:
                continue
            per[au] = per.get(au, 0) + 1
            items.append(x["bookId"])
            if len(items) == 10:
                break
        reco_rows += [("full", 0, u, b, j + 1) for j, b in enumerate(items)]
        if (k + 1) % 100 == 0:
            print(f"  {k + 1:,} / {len(users):,} — {time.time() - t0:.0f} с", flush=True)

    out_dir.mkdir(parents=True, exist_ok=True)
    pd.DataFrame(reco_rows, columns=["strategy", "round", U, I, Columns.Rank]).to_parquet(out_dir / "reco.parquet")
    pd.DataFrame(ans_rows, columns=["strategy", "round", U, I, "answer"]).to_parquet(out_dir / "answers.parquet")
    np.save(out_dir / "users.npy", users)
    print(f"Готово за {time.time() - t0:.0f} с → {out_dir}")


if __name__ == "__main__":
    main()
