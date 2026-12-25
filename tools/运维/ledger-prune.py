#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""账本定期清理 — 建议 cron 每天 05:45。

B: dm_hot_outbox_done —— 只增不减的"已提交回执"。删 committed_ms 早于 N 小时(默认 24h) 的行。
   仅 recorder 内部做 UUID 幂等查重（lib/store.js:198/217、app/lib/db.js:703、app/lib/hot-outbox.js:116 计数）；web 不读。
C: dm_archived_msg_id —— 只增不减的"已归档弹幕 msg_id 防重名单"。
   只删「场次已结束超过 N 小时 且 当前不在 dm_hot」的 skey（复活窗口只有 10 分钟，见 index.js:670-678）。
   活跃/24h 内结束的场次不删。

用法：
  python3 ledger-prune.py                # dry-run，只打印候选数
  python3 ledger-prune.py --apply        # 真删（分批小事务，批间 sleep 30ms）
  python3 ledger-prune.py --apply --dump # 另把待删行 dump 成 gz 到 backups/ledger-prune-daily/（默认不 dump）
  python3 ledger-prune.py --hours 48     # 改窗口（默认 24）
幂等；日志追加到 logs/ledger-prune.log
"""
import sqlite3, time, os, sys, gzip

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
DB = os.path.join(ROOT, "data", "v2.db")
LOGD = os.path.join(ROOT, "logs", "ledger-prune.log")
DUMPDIR = os.path.join(ROOT, "backups", "ledger-prune-daily")
CHUNK_B = 500
CHUNK_C = 5000
SLEEP = 0.03
APPLY = "--apply" in sys.argv
DUMP = "--dump" in sys.argv
HOURS = 24
if "--hours" in sys.argv:
    HOURS = float(sys.argv[sys.argv.index("--hours") + 1])


def log(s):
    line = "[%s] %s" % (time.strftime("%Y-%m-%d %H:%M:%S"), s)
    try:
        with open(LOGD, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except Exception:
        pass
    print(line, flush=True)


def main():
    now = int(time.time() * 1000)
    cut = now - int(HOURS * 3600 * 1000)
    db = sqlite3.connect(DB, timeout=30, isolation_level=None)
    db.execute("PRAGMA busy_timeout=30000")

    b_ids = [r[0] for r in db.execute("SELECT batch_id FROM dm_hot_outbox_done WHERE committed_ms < ?", (cut,))]
    c_skeys = [r[0] for r in db.execute(
        """SELECT a.skey FROM dm_archived_msg_id a
           LEFT JOIN session_map s ON s.skey = a.skey
           LEFT JOIN live_session ls ON ls.session_id = s.session_id
           WHERE a.skey NOT IN (SELECT DISTINCT skey FROM dm_hot)
           GROUP BY a.skey
           HAVING COALESCE(MAX(ls.end_ms), 0) < ? AND COALESCE(MAX(ls.status), '') != 'live'""",
        (cut,)).fetchall()]
    c_rows = 0
    for k in c_skeys:
        c_rows += db.execute("SELECT count(*) FROM dm_archived_msg_id WHERE skey=?", (k,)).fetchone()[0]

    log("start%s hours=%s B=%d C_skeys=%d C_rows=%d" % ("" if APPLY else " [dry-run]", HOURS, len(b_ids), len(c_skeys), c_rows))
    if not APPLY:
        return 0
    if not b_ids and not c_rows:
        log("nothing to do")
        return 0

    if DUMP:
        os.makedirs(DUMPDIR, exist_ok=True)
        st = time.strftime("%Y%m%d_%H%M%S")
        with gzip.open(os.path.join(DUMPDIR, "deleted_outbox_done_%s.tsv.gz" % st), "wt", encoding="utf-8") as f:
            for r in db.execute("SELECT batch_id, session_id, skey, row_count, committed_ms FROM dm_hot_outbox_done WHERE committed_ms < ?", (cut,)):
                f.write("%s\t%s\t%d\t%d\t%d\n" % r)
        with gzip.open(os.path.join(DUMPDIR, "deleted_archived_msg_id_%s.tsv.gz" % st), "wt", encoding="utf-8") as f:
            for k in c_skeys:
                for (m,) in db.execute("SELECT msg_id FROM dm_archived_msg_id WHERE skey=?", (k,)):
                    f.write("%d\t%s\n" % (k, m))

    t0 = time.time()
    done_b = 0
    for i in range(0, len(b_ids), CHUNK_B):
        part = b_ids[i:i + CHUNK_B]
        q = "DELETE FROM dm_hot_outbox_done WHERE batch_id IN (" + ",".join("?" * len(part)) + ")"
        for attempt in range(40):
            try:
                db.execute("BEGIN IMMEDIATE")
                cur = db.execute(q, part)
                db.execute("COMMIT")
                done_b += cur.rowcount
                break
            except sqlite3.OperationalError:
                try: db.execute("ROLLBACK")
                except Exception: pass
                time.sleep(0.3)
        else:
            log("B delete stuck at %d / %d" % (i, len(b_ids)))
            break
        time.sleep(SLEEP)
    log("B deleted %d in %.1fs" % (done_b, time.time() - t0))

    t0 = time.time()
    done_c = 0
    for k in c_skeys:
        while True:
            rows = db.execute("SELECT msg_id FROM dm_archived_msg_id WHERE skey=? LIMIT ?", (k, CHUNK_C)).fetchall()
            if not rows:
                break
            part = [r[0] for r in rows]
            q = "DELETE FROM dm_archived_msg_id WHERE skey=? AND msg_id IN (" + ",".join("?" * len(part)) + ")"
            for attempt in range(40):
                try:
                    db.execute("BEGIN IMMEDIATE")
                    cur = db.execute(q, [k] + part)
                    db.execute("COMMIT")
                    done_c += cur.rowcount
                    break
                except sqlite3.OperationalError:
                    try: db.execute("ROLLBACK")
                    except Exception: pass
                    time.sleep(0.3)
            else:
                log("C delete stuck skey=%s" % k)
                break
            time.sleep(SLEEP)
    log("C deleted %d in %.1fs" % (done_c, time.time() - t0))
    log("remaining outbox_done=%d archived_msg_id=%d freelist=%d" % (
        db.execute("SELECT count(*) FROM dm_hot_outbox_done").fetchone()[0],
        db.execute("SELECT count(*) FROM dm_archived_msg_id").fetchone()[0],
        db.execute("PRAGMA freelist_count").fetchone()[0]))
    db.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
