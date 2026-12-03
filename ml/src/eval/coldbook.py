"""Холодный старт книги (эксперимент E8, решения.md 3.7): находит ли система книги без единой оценки тем, кто их
потом оценит.

Данные — как в E3: подвыборка 20% (seed 42), обучение до 2021, валидация 2021, тест с 2022, каталог «известные на дату»,
правило кандидатов. 10% книг, рекомендуемых на 01.01.2022 (известны на дату, ≥ 5 оценок до 2022, с аннотацией), —
«холодные» (H): их оценки до 2022 стираются отовсюду (обучение и валидация). Выбор — отдельно в каждом слое
популярности. Тест не трогается: попадание на книгу H — разрез «скрытые», на прочие — «остальные».

Модели: популярное; TF-IDF (N = 3) и e5-base (N = 1) по всему каталогу «известных»; гибрид E3 (ранжировщик на
«холодной» валидации, 389 деревьев); тот же гибрид на нестёртых данных — точка отсчёта. Слот своего каталога, как на
сайте (4.12): только книги H, ближайшие по e5 к каждому из ≤ 10 понравившихся, места — зёрнам по очереди.

    uv run python src/eval/coldbook.py prep     # подвыборка, H, TF-IDF → data/processed/eval/ (кэш)
    uv run python src/eval/coldbook.py cold     # модели на «холодных» данных
    uv run python src/eval/coldbook.py warm     # то же на нестёртых
    uv run python src/eval/coldbook.py report   # метрики → reports/metrics/coldbook_*.csv
Этапы — отдельными процессами: в одном процессе всё не помещается в память ноутбука.
"""

import os

os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")

import argparse
import gc
import sys
import time
import warnings
from pathlib import Path

import numpy as np
import pandas as pd
from rectools import Columns

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
warnings.filterwarnings("ignore")

U, I = Columns.User, Columns.Item
ROOT = Path(__file__).resolve().parents[3]
METRICS = ROOT / "ml" / "reports" / "metrics"
CACHE = ROOT / "data" / "processed" / "eval"
SEED = 42
FRAC = 0.10
LAYERS = [(5, 9, "5–9"), (10, 19, "10–19"), (20, 49, "20–49"), (50, 199, "50–199"), (200, None, "200+")]
K, K_LIST = 10, 100
N_PROFILE = {"tfidf": 3, "e5": 1}   # E3
TREES = 389                          # E3, «известные»
SLOT_SEEDS, SLOT_PER_SEED = 10, 20   # сайт: 10 последних понравившихся; запас ближайших на зерно
T0 = time.time()
TAG = ""          # "_small" — проверка кода на 10% пользователей подвыборки (2% всех), результаты — только в кэш


def log(msg: str):
    import psutil
    rss = psutil.Process().memory_info().rss / 2**30
    print(f"[{time.time() - T0:7.0f} с] {msg} (память {rss:.2f} ГБ)", flush=True)


# ---------- выбор холодных книг ----------

def layer_of(n: pd.Series) -> pd.Series:
    out = pd.Series(pd.NA, index=n.index, dtype="object")
    for lo, hi, name in LAYERS:
        out[(n >= lo) & ((n <= hi) if hi is not None else True)] = name
    return out


def pick_cold(train_full: pd.DataFrame, eligible: set, frac: float = FRAC, seed: int = SEED) -> pd.DataFrame:
    """H: доля frac книг из eligible в каждом слое числа оценок до даты теста. Возвращает item_id, n, layer."""
    n = train_full[I].astype(str).value_counts()
    n = n[n.index.isin(eligible) & (n >= LAYERS[0][0])]
    t = pd.DataFrame({I: n.index, "n": n.to_numpy()})
    t["layer"] = layer_of(t["n"]).to_numpy()
    rng = np.random.default_rng(seed)
    parts = []
    for _, _, name in LAYERS:
        g = t[t["layer"] == name].sort_values(I)   # порядок не зависит от value_counts
        parts.append(g.iloc[rng.permutation(len(g))[:round(len(g) * frac)]])
    return pd.concat(parts).reset_index(drop=True)


def erase(df: pd.DataFrame, cold: set) -> pd.DataFrame:
    keep = ~df[I].astype(str).isin(cold)
    out = df[keep].copy()
    for col in (U, I):
        out[col] = out[col].cat.remove_unused_categories()
    return out


# ---------- метрики ----------

def per_user(reco: pd.DataFrame, hits: pd.DataFrame, k: int = K) -> pd.DataFrame:
    """NDCG@k (на достижимый максимум, как eval.metrics), Recall@k, Hit@2, Recall@2 по пользователям из hits.

    reco — user_id, item_id, rank (строки); hits — user_id, item_id без повторов. Нет рекомендаций — 0.
    """
    users = hits[U].unique()
    n_rel = hits.groupby(U).size().reindex(users)
    r = reco[(reco[Columns.Rank] <= k)][[U, I, Columns.Rank]]
    r = r[r[U].isin(set(users))].merge(hits.assign(hit=1), on=[U, I], how="inner")
    disc = 1 / np.log2(r[Columns.Rank].to_numpy() + 1)
    dcg = pd.Series(disc, index=r[U].to_numpy()).groupby(level=0).sum().reindex(users, fill_value=0.0)
    ideal_cum = np.cumsum(1 / np.log2(np.arange(1, k + 1) + 1))
    idcg = ideal_cum[np.minimum(n_rel.to_numpy(), k) - 1]
    tp = r.groupby(U).size().reindex(users, fill_value=0)
    tp2 = r[r[Columns.Rank] <= 2].groupby(U).size().reindex(users, fill_value=0)
    return pd.DataFrame({"ndcg": dcg.to_numpy() / idcg, "recall": tp.to_numpy() / n_rel.to_numpy(),
                         "hit2": (tp2.to_numpy() > 0).astype(float), "recall2": tp2.to_numpy() / n_rel.to_numpy()},
                        index=pd.Index(users, name=U))


def ci(values: np.ndarray, n_boot: int = 1000, seed: int = SEED) -> tuple[float, float]:
    rng = np.random.default_rng(seed)
    m = np.array([values[rng.integers(0, len(values), len(values))].mean() for _ in range(n_boot)])
    return float(np.quantile(m, 0.025)), float(np.quantile(m, 0.975))


def paired(a: pd.Series, b: pd.Series, n_boot: int = 1000, seed: int = SEED) -> dict:
    """a − b на общих пользователях (пересечение): разница и 95%-интервал."""
    idx = a.index.intersection(b.index)
    d = (a.reindex(idx) - b.reindex(idx)).to_numpy()
    lo, hi = ci(d, n_boot, seed)
    return {"пользователей": len(idx), "среднее a": float(a.reindex(idx).mean()), "среднее b": float(b.reindex(idx).mean()),
            "разница": float(d.mean()), "ДИ low": lo, "ДИ high": hi}


# ---------- слот своего каталога ----------

def slot_lists(train: pd.DataFrame, users, pool_ids: np.ndarray, sims_fn, authors: pd.Series, k: int = K
               ) -> pd.DataFrame:
    """Слот, как на сайте (backend ownForYou): зёрна — до SLOT_SEEDS понравившихся (4–5★; сначала пятёрки, потом
    свежие), у каждого — ближайшие книги пула; места по одному раздаются зёрнам, от которых взято меньше (порядок
    профиля), книга другого автора, если есть. sims_fn(seed_ids) → матрица близости зёрна × пул."""
    t = pd.DataFrame({U: train[U].astype(str), I: train[I].astype(str), "r": train["rating"].to_numpy(),
                      "dt": train[Columns.Datetime].to_numpy()})
    t = t[t[U].isin(set(users)) & (t["r"] >= 4)]
    t = t.sort_values([U, "r", "dt"], ascending=[True, False, False], kind="stable").drop_duplicates([U, I])
    t = t[t[I].isin(set(authors.index))]   # только книги каталога (у них есть векторы)
    seeds = t.groupby(U).head(SLOT_SEEDS)
    seed_ids = seeds[I].unique()
    near = {}
    for s in range(0, len(seed_ids), 2000):
        chunk = seed_ids[s:s + 2000]
        sims = sims_fn(chunk)
        kk = min(SLOT_PER_SEED, sims.shape[1] - 1)
        top = np.argpartition(-sims, kk, axis=1)[:, :kk + 1] if kk < SLOT_PER_SEED else \
            np.argpartition(-sims, kk, axis=1)[:, :kk]
        order = np.take_along_axis(-sims, top, axis=1).argsort(axis=1)
        top = np.take_along_axis(top, order, axis=1)
        for sid, row in zip(chunk, top):
            near[sid] = pool_ids[row]
    auth = authors.reindex(pool_ids)
    auth = dict(zip(pool_ids, auth.fillna(pd.Series(pool_ids, index=pool_ids)).to_numpy()))
    out_u, out_i = [], []
    for u, g in seeds.groupby(U, sort=False):
        lists = [near[s] for s in g[I]]
        used = [0] * len(lists)
        picked, picked_auth = [], set()
        while len(picked) < k:
            order = sorted(range(len(lists)), key=lambda j: used[j])   # устойчиво: при равенстве — порядок профиля
            choice = None
            for need_other in (True, False):
                for j in order:
                    for b in lists[j]:
                        if b in picked or (need_other and auth[b] in picked_auth):
                            continue
                        choice = (j, b)
                        break
                    if choice:
                        break
                if choice:
                    break
            if not choice:
                break
            used[choice[0]] += 1
            picked.append(choice[1])
            picked_auth.add(auth[choice[1]])
        out_u += [u] * len(picked)
        out_i += picked
    df = pd.DataFrame({U: out_u, I: out_i})
    df[Columns.Rank] = df.groupby(U).cumcount() + 1
    return df


def random_lists(users, pool_ids: np.ndarray, k: int = K, seed: int = SEED) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    items = np.stack([pool_ids[rng.choice(len(pool_ids), k, replace=False)] for _ in users])
    return pd.DataFrame({U: np.repeat(np.asarray(users), k), I: items.ravel(),
                         Columns.Rank: np.tile(np.arange(1, k + 1), len(users))})


def recommend_e5(ctx, train, users, k, allowed, profile_from):
    """content.recommend для e5, но на процессоре (numpy, пачками): первое плотное умножение на видеокарте подгружает
    cuBLAS, и процесс вырастает на ~2 ГБ — на ноутбуке с 16 ГБ этого запаса нет. Логика та же: профиль — среднее
    векторов понравившихся из profile_from, без оценённых в train, только allowed. Порядок при равных баллах может
    отличаться от GPU-версии (float32 против float16)."""
    from content.recommend import _profile_weights, _viewed

    item_index = pd.Index(ctx["ids_all"])
    users = np.asarray(users)
    E = ctx["E5"]
    profiles = np.asarray(_profile_weights(profile_from, users, item_index) @ E, np.float32)
    viewed = _viewed(train, users, item_index).tocsr()
    blocked = ~np.asarray(allowed)
    out_i, out_s = [], []
    for st in range(0, len(users), 64):     # пачка × 408 тыс. книг: argpartition держит индексы int64 той же формы
        sc = profiles[st:st + 64] @ E.T
        sc[:, blocked] = -np.inf
        v = viewed[st:st + 64].tocoo()
        sc[v.row, v.col] = -np.inf
        top = np.argpartition(-sc, k, axis=1)[:, :k]
        val = np.take_along_axis(sc, top, axis=1)
        order = np.argsort(-val, axis=1, kind="stable")
        out_i.append(np.take_along_axis(top, order, axis=1))
        out_s.append(np.take_along_axis(val, order, axis=1))
    items = np.vstack(out_i)
    return pd.DataFrame({U: np.repeat(users, k), I: item_index.to_numpy()[items.ravel()],
                         Columns.Score: np.vstack(out_s).ravel(), Columns.Rank: np.tile(np.arange(1, k + 1), len(users))})


# ---------- сценарий: модели на одних данных ----------

def scenario(name, train, val, test, books, ctx, first, best, cold_pool=None):
    """Популярное, TF-IDF, e5, гибрид E3 (+ слот, если cold_pool) на данных train/val (уже стёртых или нет).

    Возвращает рекомендации {модель: DataFrame user_id, item_id, rank} для пользователей теста.
    """
    import optuna  # noqa: F401  (параметры уже прочитаны)
    from cf.models import fit_model
    from content.recommend import recommend
    from eval.coldstart import truncate_history
    from eval.data import TEST_START, VAL_START, drop_rare, known_at
    from eval.metrics import eval_users
    from hybrid import blend, candidates, ranker
    from rectools.models import PopularModel

    train_full = pd.concat([train, val])
    users_val, users_test = eval_users(train, val), eval_users(train_full, test)
    log(f"{name}: пользователей val {len(users_val):,}, test {len(users_test):,}")
    ids_all = ctx["ids_all"]
    vectors = {"tfidf": ctx["X_tfidf"], "e5": ctx["E5"]}
    parts = {"val": (train, val, users_val, VAL_START), "test": (train_full, test, users_test, TEST_START)}
    reco, model = {}, None
    for pname, (tr, part, users, cutoff) in parts.items():
        L = {}
        knn, ds = fit_model("knn", best["knn"], tr)
        L["knn"] = knn.recommend(users, ds, k=K_LIST, filter_viewed=True, on_unsupported_targets="ignore")
        del knn, ds
        gc.collect()
        log(f"{name} {pname}: ItemKNN")
        als = fit_model("als", best["als"], tr)
        L["als"] = als[0].recommend(users, als[1], k=K_LIST, filter_viewed=True, on_unsupported_targets="ignore")
        log(f"{name} {pname}: ALS")
        mask = ctx["allowed"] & known_at(ids_all, first, cutoff)
        for s in ["tfidf", "e5"]:
            prof = truncate_history(tr, users, N_PROFILE[s])
            L[s] = (recommend(vectors[s], ids_all, tr, users, k=K_LIST, allowed=mask, profile_from=prof) if s == "tfidf"
                    else recommend_e5(ctx, tr, users, K_LIST, mask, prof))
            gc.collect()
            log(f"{name} {pname}: {s}")
        L = {s: candidates.drop_survivors(lst, tr) for s, lst in L.items()}
        log(f"{name} {pname}: списки моделей готовы")
        if pname == "test":
            pop = PopularModel(popularity="n_users").fit(to_ds(tr))
            reco["популярное"] = drop_rare(pop.recommend(users, to_ds(tr), k=K_LIST, filter_viewed=True,
                                                         on_unsupported_targets="ignore"), tr, k=K)
            reco["TF-IDF"] = L["tfidf"][L["tfidf"][Columns.Rank] <= K]
            reco["e5-base"] = L["e5"][L["e5"][Columns.Rank] <= K]
            reco["ItemKNN"] = L["knn"][L["knn"][Columns.Rank] <= K]
        c = candidates.build(L, tr, users, books, ctx, cutoff, N_PROFILE, als=als,
                             sources=("knn", "tfidf", "e5", "als"))
        del L, als
        gc.collect()
        log(f"{name} {pname}: кандидатов {len(c):,}")
        if pname == "val":   # ранжировщик — сразу, чтобы кандидаты val и test не лежали в памяти вместе
            c = candidates.add_labels(c, part)
            model = ranker.fit(c, users_val, iterations=TREES)
        else:
            reco["гибрид"] = blend.top_k(c, ranker.predict(model, c))
            if cold_pool is not None:
                in_c = c[c[I].isin(cold_pool)]
                hits_c = candidates.add_labels(in_c, part)["hit"].sum()
                reco["_кандидаты"] = pd.DataFrame({"кандидатов H на пользователя": [len(in_c) / len(users_test)],
                                                   "попаданий на H в кандидатах": [int(hits_c)]})
        del c
        gc.collect()
    for m in reco:
        if not m.startswith("_"):
            reco[m] = reco[m].assign(**{U: reco[m][U].astype(str), I: reco[m][I].astype(str)})
    if cold_pool is not None:
        reco.update(slots(train_full, users_test, cold_pool, ctx))
    log(f"{name}: готово")
    return reco, users_test


def to_ds(tr):
    from eval.data import to_dataset
    return to_dataset(tr)


def slots(train_full, users, cold_pool, ctx):
    """Слот среди книг H: e5, TF-IDF (тот же отбор зёрнами), случайные."""
    from sklearn.preprocessing import normalize

    ids_all = pd.Index(ctx["ids_all"])
    pool = np.array(sorted(cold_pool))
    pi = ids_all.get_indexer(pool)
    authors = ctx["authors"]
    E_pool_T = np.ascontiguousarray(ctx["E5"][pi].T)       # на процессоре: см. recommend_e5
    X_pool_T = ctx["X_tfidf"][pi].T.tocsc()

    def e5_sims(seed_ids):
        return ctx["E5"][ids_all.get_indexer(seed_ids)] @ E_pool_T

    def tfidf_sims(seed_ids):
        s = normalize(ctx["X_tfidf"][ids_all.get_indexer(seed_ids)])
        return (s @ X_pool_T).toarray()

    out = {}
    for name, fn in [("слот e5", e5_sims), ("слот TF-IDF", tfidf_sims)]:
        out[name] = slot_lists(train_full, users, pool, fn, authors)
        log(f"{name}: готово")
    out["слот случайно"] = random_lists(users, pool)
    return out


# ---------- главное: этапы отдельными процессами (память: 16 ГБ на всё) ----------

def read_sub() -> pd.DataFrame:
    sub = pd.read_parquet(CACHE / "coldbook_sub.parquet")
    if TAG:
        users = sub[U].unique()
        keep = np.random.default_rng(SEED).choice(users, len(users) // 10, replace=False)
        sub = sub[sub[U].isin(set(keep))].reset_index(drop=True)
    return sub


def out_path(name: str) -> Path:
    """Файл результата: полный прогон — reports/metrics, проверка (TAG) — кэш."""
    return (CACHE if TAG else METRICS) / f"{name}{TAG}.csv"


def load_prepared():
    """Подвыборка, разбиение, H и векторы из кэша этапа prep."""
    import scipy.sparse as sp
    from content.embeddings import catalog
    from eval.data import time_split

    sub = read_sub()
    for col in (U, I):
        sub[col] = sub[col].astype("category")
    train, val, test = time_split(sub)
    first = pd.read_parquet(CACHE / "coldbook_first.parquet")["first"]
    books = pd.read_parquet(CACHE / "coldbook_books.parquet")
    H = pd.read_parquet(CACHE / "coldbook_H.parquet")
    ctx = {"X_tfidf": sp.load_npz(CACHE / "coldbook_tfidf.npz").tocsr(),
           "E5": np.asarray(catalog("e5-base"), np.float32),     # для профилей и признаков (float32, без копий)
           "ids_all": books["parent_asin"].to_numpy(), "allowed": books["allowed"].to_numpy(),
           "authors": books.set_index("parent_asin")["author"]}
    return train, val, test, first, books.drop(columns="allowed"), H, ctx


def stage_prep():
    import scipy.sparse as sp
    from content.embeddings import load_books
    from content.recommend import tfidf_vectors
    from eval.data import TEST_START, first_seen, known_at, load_ratings, subsample_users, time_split
    from eval.search import informative

    ratings = load_ratings()
    first = first_seen(ratings)
    sub = subsample_users(ratings, 0.2, seed=SEED)
    del ratings
    gc.collect()
    CACHE.mkdir(parents=True, exist_ok=True)
    sub.assign(**{U: sub[U].astype(str), I: sub[I].astype(str)}).to_parquet(CACHE / "coldbook_sub.parquet", index=False)
    first.rename("first").to_frame().to_parquet(CACHE / "coldbook_first.parquet")
    train, val, test = time_split(sub)
    train_full = pd.concat([train, val])

    books = load_books(["parent_asin", "author", "year", "cat2", "cat3", "text", "features", "categories"])
    ids_all = books["parent_asin"].to_numpy()
    allowed = informative(books)
    X_tfidf, _ = tfidf_vectors(books["text"])
    sp.save_npz(CACHE / "coldbook_tfidf.npz", X_tfidf)
    del X_tfidf
    books[["parent_asin", "author", "year", "cat2", "cat3"]].assign(allowed=allowed).to_parquet(
        CACHE / "coldbook_books.parquet", index=False)

    eligible = set(ids_all[allowed & known_at(ids_all, first, TEST_START)])
    H = pick_cold(train_full, eligible)
    cold = set(H[I])
    H.to_parquet(CACHE / "coldbook_H.parquet", index=False)

    hits = test[test["rating"] >= 4]
    hits = pd.DataFrame({U: hits[U].astype(str), I: hits[I].astype(str)}).drop_duplicates()
    before = set(zip(train_full[U].astype(str), train_full[I].astype(str)))
    rerated = np.fromiter((p in before for p in zip(hits[U], hits[I])), bool, len(hits))
    is_h = hits[I].isin(cold) & ~rerated
    n = train_full[I].astype(str).value_counts()
    size = pd.DataFrame([{
        "книг, из которых выбирали (≥ 5 оценок)": int(((n >= 5) & n.index.isin(eligible)).sum()),
        "книг H": len(H), **{f"H {name}": int((H["layer"] == name).sum()) for _, _, name in LAYERS},
        "оценок до 2022 стёрто": int(train_full[I].astype(str).isin(cold).sum()),
        "доля оценок до 2022": float(train_full[I].astype(str).isin(cold).mean()),
        "попаданий теста на H": int(is_h.sum()), "пользователей с попаданием на H": int(hits.loc[is_h, U].nunique()),
        "повторных оценок (не попадание)": int(rerated.sum()),
    }])
    print(size.T.to_string(header=False))
    size.to_csv(METRICS / "coldbook_size.csv", index=False)
    log("prep: готово")


def stage_models(scen: str):
    import optuna
    from cf.tune import STORAGE, best_params

    train, val, test, first, books, H, ctx = load_prepared()
    best = {k: best_params(optuna.load_study(study_name=k, storage=f"sqlite:///{STORAGE}")) for k in ["knn", "als"]}
    log("каталог и векторы загружены")
    cold = set(H[I])
    if scen == "cold":
        reco, users = scenario("холодные", erase(train, cold), erase(val, cold), test, books, ctx, first, best,
                               cold_pool=cold)
        reco.pop("_кандидаты").to_csv(out_path("coldbook_candidates"), index=False)
    else:
        reco, users = scenario("нестёртые", train, val, test, books, ctx, first, best)
        reco = {f"{m} (нестёртые)": r for m, r in reco.items() if m in ("гибрид", "ItemKNN")}
    out = pd.concat([r[[U, I, Columns.Rank]].assign(model=m) for m, r in reco.items()], ignore_index=True)
    out.to_parquet(CACHE / f"coldbook_reco_{scen}{TAG}.parquet", index=False)
    pd.DataFrame({U: users}).to_parquet(CACHE / f"coldbook_users_{scen}{TAG}.parquet", index=False)
    log(f"{scen}: сохранено")


def stage_report():
    from eval.data import time_split

    sub = read_sub()
    train, val, test = time_split(sub)
    train_full = pd.concat([train, val])
    H = pd.read_parquet(CACHE / "coldbook_H.parquet")
    cold = set(H[I])
    hits = test[test["rating"] >= 4][[U, I]].drop_duplicates()
    before = set(zip(train_full[U], train_full[I]))
    hits = hits[~np.fromiter((p in before for p in zip(hits[U], hits[I])), bool, len(hits))]
    is_h = hits[I].isin(cold)
    layer = H.set_index(I)["layer"]
    slices = {"скрытые": hits[is_h], "остальные": hits[~is_h]}
    for _, _, name in LAYERS:
        slices[f"скрытые {name}"] = hits[is_h & hits[I].map(layer).eq(name)]

    # Одни и те же пользователи в обоих сценариях (разницы парные): проверяемые и там, и там
    users = set.intersection(*[set(pd.read_parquet(CACHE / f"coldbook_users_{s}{TAG}.parquet")[U])
                               for s in ("cold", "warm")])
    pu, rows = {}, []
    for scen, label in [("cold", "холодные"), ("warm", "нестёртые")]:
        reco = pd.read_parquet(CACHE / f"coldbook_reco_{scen}{TAG}.parquet")
        reco = reco[reco[U].isin(users)]
        # Сколько книг H модель вообще ставит в топ-10: правило кандидатов их не выкидывает (у них 0 оценок, а не 1–4),
        # но ранжировщик может опускать книги без оценок
        top = reco[reco[Columns.Rank] <= K]
        print(scen, "доля книг H в топ-10:", top[I].isin(cold).groupby(top["model"]).mean().round(4).to_dict(), flush=True)
        for m, r in reco.groupby("model", sort=False):
            for sname, h in slices.items():
                h = h[h[U].isin(users)]
                if not len(h) or (m.startswith("слот") and not sname.startswith("скрытые")):
                    continue
                p = per_user(r, h)
                pu[(m, sname)] = p
                lo, hi = ci(p["ndcg"].to_numpy())
                rows.append({"модель": m, "данные": label, "разрез": sname, "пользователей": len(p),
                             "NDCG@10": p["ndcg"].mean(), "NDCG ДИ low": lo, "NDCG ДИ high": hi,
                             "Recall@10": p["recall"].mean(), "Hit@2": p["hit2"].mean(), "Recall@2": p["recall2"].mean()})
    res = pd.DataFrame(rows)
    res.to_csv(out_path("coldbook_metrics"), index=False)
    print(res.round(4).to_string(index=False))

    pairs = [("гибрид", "TF-IDF", "скрытые"), ("гибрид", "e5-base", "скрытые"), ("TF-IDF", "e5-base", "скрытые"),
             ("гибрид", "гибрид (нестёртые)", "скрытые"), ("гибрид", "гибрид (нестёртые)", "остальные"),
             ("ItemKNN", "ItemKNN (нестёртые)", "остальные"),
             ("слот e5", "слот случайно", "скрытые"), ("слот TF-IDF", "слот случайно", "скрытые"),
             ("слот e5", "слот TF-IDF", "скрытые")]
    drows = []
    for a, b, s in pairs:
        for metric in (["ndcg", "hit2"] if a.startswith("слот") else ["ndcg"]):
            drows.append({"a": a, "b": b, "разрез": s, "метрика": metric, **paired(pu[(a, s)][metric], pu[(b, s)][metric])})
    diffs = pd.DataFrame(drows)
    diffs.to_csv(out_path("coldbook_diffs"), index=False)
    print(diffs.round(4).to_string(index=False))
    pd.concat({f"{m}|{s}": p for (m, s), p in pu.items()}, names=["ключ"]).to_parquet(CACHE / f"coldbook_per_user{TAG}.parquet")
    log("report: готово")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("stage", choices=["prep", "cold", "warm", "report"])
    ap.add_argument("--small", action="store_true", help="проверка: 10%% пользователей подвыборки, результаты в кэш")
    args = ap.parse_args()
    global TAG
    TAG = "_small" if args.small else ""
    sys.stdout.reconfigure(encoding="utf-8")
    {"prep": stage_prep, "cold": lambda: stage_models("cold"), "warm": lambda: stage_models("warm"),
     "report": stage_report}[args.stage]()


if __name__ == "__main__":
    main()
