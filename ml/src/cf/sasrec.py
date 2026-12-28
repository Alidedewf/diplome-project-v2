"""SASRec — модель 7 из решения.md, 3.2: трансформер по последовательности прочтений (RecTools, GPU).

Протокол тот же, что в E1 (3.1): подвыборка 20%, обучение до 2021, валидация 2021, тест с 2022, топ-10 без оценённых,
правило кандидатов (drop_rare), те же пользователи и метрики. Конфигурация и число эпох выбираются только по валидации;
на тест — один прогон лучшей, обученной на обучении + валидации. Для парного сравнения рядом заново считается ItemKNN.

    cd ml
    uv run python src/cf/sasrec.py prep     # подвыборка в кэш (models/experiments/sasrec/)
    uv run python src/cf/sasrec.py tune     # подбор на валидации; прерванный продолжается с готовых конфигураций
    uv run python src/cf/sasrec.py test     # один прогон на тесте и сравнение с ItemKNN
    uv run python src/cf/sasrec.py repeat   # разброс между запусками выбранной конфигурации, только валидация

--smoke — проверка кода: 10% пользователей подвыборки, 1 эпоха, тест не трогает, в отчёты ничего не пишет.
"""

import argparse
import json
import logging
import os
import sys
import threading
import time
import warnings
from pathlib import Path

os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")
os.environ.setdefault("CUDA_MODULE_LOADING", "LAZY")   # меньше оперативной памяти на библиотеки CUDA
warnings.filterwarnings("ignore")

import numpy as np
import pandas as pd
import psutil
import pyarrow.parquet as pq
import torch
from pytorch_lightning import Trainer, seed_everything
from rectools import Columns
from rectools.models import SASRecModel

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from cf.models import SEED, fit_recommend
from eval.data import PROCESSED, ROOT, drop_rare, time_split, to_dataset
from eval.metrics import K, eval_users, evaluate, paired_bootstrap, with_ci

CACHE = ROOT / "models" / "experiments" / "sasrec"
REPORTS = ROOT / "ml" / "reports" / "metrics"
K_GEN = K + 20          # запас под правило кандидатов, как в 06_cf_models.ipynb
STEP, MAX_EPOCHS, PATIENCE = 4, 40, 2   # проверка раз в 4 эпохи, стоп после 2 проверок без улучшения
MIN_FREE_GB = 0.6       # меньше свободной памяти — останавливаемся сами, готовые конфигурации сохранены
KNN = {"similarity": "bm25", "K": 565, "K1": 0.3355838788284944, "B": 0.28920875241277766, "weighted": True}   # лучшие параметры E1 (models/optuna/cf.db, 3.2)

# Каталог 84 тыс. книг: полный softmax не помещается в 6 ГБ, поэтому потери — со случайными негативами
CONFIGS = {
    "base": {"n_factors": 128, "n_blocks": 2, "n_heads": 2, "loss": "gBCE", "gbce_t": 0.75, "n_negatives": 256, "dropout_rate": 0.2},
    "drop05": {"n_factors": 128, "n_blocks": 2, "n_heads": 2, "loss": "gBCE", "gbce_t": 0.75, "n_negatives": 256, "dropout_rate": 0.5},
    "ssm": {"n_factors": 128, "n_blocks": 2, "n_heads": 2, "loss": "sampled_softmax", "n_negatives": 256, "dropout_rate": 0.2},
    "wide": {"n_factors": 256, "n_blocks": 2, "n_heads": 4, "loss": "gBCE", "gbce_t": 0.75, "n_negatives": 256, "dropout_rate": 0.5},
    "shallow": {"n_factors": 128, "n_blocks": 1, "n_heads": 1, "loss": "gBCE", "gbce_t": 0.75, "n_negatives": 256, "dropout_rate": 0.5},
}


def memory_guard():
    def watch():
        while True:
            free = psutil.virtual_memory().available / 2**30
            if free < MIN_FREE_GB:
                m = psutil.Process().memory_info()
                print(f"СТОП: свободно {free:.1f} ГБ памяти (процесс {m.rss / 2**30:.1f} ГБ, пик {getattr(m, 'peak_wset', m.rss) / 2**30:.1f} ГБ)", flush=True)
                os._exit(3)
            time.sleep(1)
    threading.Thread(target=watch, daemon=True).start()


def trainer(**_):
    return Trainer(max_epochs=1, min_epochs=1, accelerator="gpu", devices=1, precision="16-mixed", logger=False,
                   enable_checkpointing=False, enable_progress_bar=False, enable_model_summary=False)


def make(cfg: dict, seed: int = SEED) -> SASRecModel:
    seed_everything(seed, verbose=False)
    return SASRecModel(**cfg, session_max_len=50, lr=1e-3, batch_size=128, recommend_batch_size=256,
                       get_trainer_func=trainer, recommend_torch_device="cuda")


def splits(smoke=False):
    sub = pd.read_parquet(CACHE / "sub20.parquet")
    for c in (Columns.User, Columns.Item):
        sub[c] = sub[c].astype("category")
    if smoke:
        users = sub[Columns.User].cat.categories.to_series().sample(frac=0.1, random_state=1)
        sub = sub[sub[Columns.User].isin(users)].reset_index(drop=True)
    return time_split(sub)


def recommend(model, ds, train, users):
    reco = model.recommend(users, ds, k=K_GEN, filter_viewed=True, on_unsupported_targets="ignore")
    return drop_rare(reco, train, k=K)


def ndcg(table):
    return table.set_index("разрез")[f"NDCG@{K}"]


def prep():
    """Та же подвыборка, что subsample_users(load_ratings(), 0.2), но без строк в памяти: load_ratings на всех 9 млн
    оценок берёт больше 2 ГБ. Порядок пользователей — порядок появления в файле, как у Series.unique()."""
    CACHE.mkdir(parents=True, exist_ok=True)
    t = pq.read_table(PROCESSED / "ratings_clean.parquet", read_dictionary=["user_id", "parent_asin"]).unify_dictionaries()
    code = {c: np.concatenate([ch.indices.to_numpy() for ch in t[c].chunks]) for c in ("user_id", "parent_asin")}
    names = {c: t[c].chunk(0).dictionary for c in code}
    users = pd.unique(code["user_id"])
    chosen = np.random.default_rng(SEED).choice(users, size=int(len(users) * 0.2), replace=False)
    mask = np.isin(code["user_id"], chosen)
    books, n = np.unique(code["parent_asin"][mask], return_counts=True)
    mask &= np.isin(code["parent_asin"], books[n >= 5])
    sub = pd.DataFrame({
        Columns.User: names["user_id"].take(code["user_id"][mask]).to_pandas(),
        Columns.Item: names["parent_asin"].take(code["parent_asin"][mask]).to_pandas(),
        "rating": t["rating"].to_numpy()[mask],
        Columns.Datetime: pd.to_datetime(t["timestamp"].to_numpy()[mask], unit="ms"),
    })
    sub.to_parquet(CACHE / "sub20.parquet")
    train, val, test_part = splits()
    print(f"подвыборка: {len(sub):,} оценок; обучение {len(train):,}, книг {train[Columns.Item].nunique():,}; "
          f"проверяем {len(eval_users(train, val)):,} на валидации и "
          f"{len(eval_users(pd.concat([train, val]), test_part)):,} на тесте (в E1 — 21 350 и 20 009)")


def tune(smoke=False):
    train, val = splits(smoke)[:2]     # тестовую часть в памяти не держим
    users = eval_users(train, val)
    ds = to_dataset(train, weighted=False)
    print(f"обучение {len(train):,} оценок, проверяем {len(users):,} пользователей", flush=True)
    path = CACHE / "trials.csv"
    log = pd.read_csv(path).to_dict("records") if path.exists() and not smoke else []
    finished = {r["config"] for r in log}
    for name, cfg in list(CONFIGS.items())[: 1 if smoke else None]:
        if name in finished:
            continue
        model, best, bad, rows, t0 = make(cfg), -1.0, 0, [], time.time()
        for epoch in range(STEP, MAX_EPOCHS + 1, STEP) if not smoke else [1]:
            n = 1 if smoke else STEP
            model.fit_partial(ds, min_epochs=n, max_epochs=n)
            table, _ = evaluate(recommend(model, ds, train, users), train, val, users)
            s = ndcg(table)
            rows.append({"config": name, "epochs": epoch, "NDCG@10": s["все"], "NDCG@10 старые": s["старые"],
                         "секунд": round(time.time() - t0), "параметры": json.dumps(cfg)})
            print(f"{name} эпоха {epoch}: все {s['все']:.4f} / старые {s['старые']:.4f}, {rows[-1]['секунд']} с, "
                  f"видеопамять {torch.cuda.max_memory_allocated() / 2**30:.1f} ГБ, "
                  f"процесс {psutil.Process().memory_info().rss / 2**30:.1f} ГБ", flush=True)
            if s["все"] > best:
                best, bad = s["все"], 0
            else:
                bad += 1
                if bad >= PATIENCE:
                    break
        log += rows
        if not smoke:   # конфигурация дошла до конца — записываем целиком
            pd.DataFrame(log).to_csv(path, index=False, encoding="utf-8")
        del model
        torch.cuda.empty_cache()
    if not smoke:
        pd.DataFrame(log).to_csv(REPORTS / "sasrec_trials.csv", index=False, encoding="utf-8")


def test():
    log = pd.read_csv(CACHE / "trials.csv")
    if set(log["config"]) != set(CONFIGS):
        raise SystemExit("подбор не закончен: сначала tune")
    best = log.loc[log["NDCG@10"].idxmax()]
    train, val, test_part = splits()
    rows, diffs = [], []
    for part_name, tr, part in [("val", train, val), ("test", pd.concat([train, val]), test_part)]:
        users = eval_users(tr, part)
        t0 = time.time()
        ds = to_dataset(tr, weighted=False)
        model = make(CONFIGS[best["config"]])
        for _ in range(0, int(best["epochs"]), STEP):
            model.fit_partial(ds, min_epochs=STEP, max_epochs=STEP)
        reco = recommend(model, ds, tr, users)
        seconds = time.time() - t0
        knn, knn_seconds = fit_recommend("knn", KNN, tr, users, k=K_GEN)
        per_user = {}
        for name, r, s in [("7 SASRec", reco, seconds), ("4 ItemKNN", drop_rare(knn, tr, k=K), knn_seconds)]:
            table, per_user[name] = evaluate(r, tr, part, users)
            rows.append(with_ci(table, per_user[name]).assign(модель=name, часть=part_name, секунд=round(s)))
        for cut in ("все", "старые"):
            d = paired_bootstrap(per_user["7 SASRec"][cut], per_user["4 ItemKNN"][cut])
            diffs.append({"часть": part_name, "разрез": cut, "сравнение": "SASRec − ItemKNN", **d})
        del model
        torch.cuda.empty_cache()
    pd.concat(rows).to_csv(REPORTS / "sasrec.csv", index=False, encoding="utf-8")
    pd.DataFrame(diffs).to_csv(REPORTS / "sasrec_significance.csv", index=False, encoding="utf-8")
    print(f"лучшая: {best['config']}, эпох {best['epochs']}")
    print(pd.concat(rows)[["часть", "модель", "разрез", "пользователей", "NDCG@10", "NDCG@10 95% ДИ", "Coverage@10", "секунд"]].to_string())
    print(pd.DataFrame(diffs).to_string())


def repeat():
    """Одна и та же конфигурация, несколько обучений: насколько NDCG меняется сама по себе. Тест не трогает."""
    log = pd.read_csv(CACHE / "trials.csv")
    best = log.loc[log["NDCG@10"].idxmax()]
    train, val = splits()[:2]
    users = eval_users(train, val)
    ds = to_dataset(train, weighted=False)
    path = REPORTS / "sasrec_repeats.csv"
    rows = pd.read_csv(path).to_dict("records") if path.exists() else []
    # проверка после 4-й эпохи — как в tune, без неё — как в test
    for seed, check in [(SEED, True), (SEED, False), (1, False), (2, False)][len(rows):]:
        model, t0 = make(CONFIGS[best["config"]], seed), time.time()
        for epoch in range(STEP, int(best["epochs"]) + 1, STEP):
            model.fit_partial(ds, min_epochs=STEP, max_epochs=STEP)
            if check and epoch < best["epochs"]:
                recommend(model, ds, train, users)
        s = ndcg(evaluate(recommend(model, ds, train, users), train, val, users)[0])
        rows.append({"config": best["config"], "epochs": int(best["epochs"]), "seed": seed, "проверка по ходу": check,
                     "NDCG@10": s["все"], "NDCG@10 старые": s["старые"], "секунд": round(time.time() - t0)})
        print(rows[-1], flush=True)
        pd.DataFrame(rows).to_csv(path, index=False, encoding="utf-8")
        del model
        torch.cuda.empty_cache()


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("stage", choices=["prep", "tune", "test", "repeat"])
    ap.add_argument("--smoke", action="store_true")
    a = ap.parse_args()
    logging.getLogger("pytorch_lightning").setLevel(logging.ERROR)
    torch.set_float32_matmul_precision("high")
    memory_guard()
    {"prep": prep, "tune": lambda: tune(a.smoke), "test": test, "repeat": repeat}[a.stage]()
