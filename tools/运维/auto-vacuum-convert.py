#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""一次性：把 v2.db 切到 auto_vacuum=INCREMENTAL，并借这次 VACUUM 压实/回收空闲页。

背景：
  - 长期运行后库里有不少空闲页（freelist）+ 页内空隙；整库 VACUUM 一次可以压实。
  - 转成 auto_vacuum=INCREMENTAL 之后，用 incremental-vacuum.js 小步回收即可，不用再整库 VACUUM。
影响：VACUUM 期间持有写锁约 30~60 秒（recorder 的 BEGIN 会 busy 等 20s 超时一次，
      之后走它自己的 hotRetry 重试队列补回）。
      所以建议在在播数很少的时段（凌晨）执行。
用法：python3 auto-vacuum-convert.py [--apply]   # 不带 --apply 只打印状态
日志：logs/auto-vacuum.log
"""
import sqlite3, time, os, sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
DB = os.path.join(ROOT, "data", "v2.db")
LOGD = os.path.join(ROOT, "logs", "auto-vacuum.log")
APPLY = "--apply" in sys.argv


def log(s):
    line = "[%s] %s" % (time.strftime("%Y-%m-%d %H:%M:%S"), s)
    try:
        with open(LOGD, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except Exception:
        pass
    print(line, flush=True)


def sz(p):
    try:
        return os.path.getsize(p)
    except OSError:
        return -1


def main():
    db = sqlite3.connect(DB, timeout=60, isolation_level=None)
    db.execute("PRAGMA busy_timeout=60000")
    av = db.execute("PRAGMA auto_vacuum").fetchone()[0]
    pc = db.execute("PRAGMA page_count").fetchone()[0]
    fl = db.execute("PRAGMA freelist_count").fetchone()[0]
    log("before: auto_vacuum=%s page_count=%s freelist=%s db=%s wal=%s" % (av, pc, fl, sz(DB), sz(DB + "-wal")))
    if av == 2:
        log("already INCREMENTAL (auto_vacuum=2), nothing to do")
        return 0
    if not APPLY:
        log("dry-run: 将执行 PRAGMA auto_vacuum=INCREMENTAL; VACUUM; (need --apply)")
        return 0

    t0 = time.time()
    db.execute("PRAGMA auto_vacuum=INCREMENTAL")
    db.execute("VACUUM")
    log("VACUUM done in %.1fs" % (time.time() - t0))

    av2 = db.execute("PRAGMA auto_vacuum").fetchone()[0]
    pc2 = db.execute("PRAGMA page_count").fetchone()[0]
    fl2 = db.execute("PRAGMA freelist_count").fetchone()[0]
    log("after: auto_vacuum=%s page_count=%s freelist=%s db=%s wal=%s" % (av2, pc2, fl2, sz(DB), sz(DB + "-wal")))

    # 把 VACUUM 期间涨大的 WAL 截回（别的连接在忙时可能 busy，试几次就好；不行还有每天 05:40 的 wal-shrink）
    for i in range(10):
        try:
            r = db.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
            log("wal_checkpoint(TRUNCATE) -> %s" % (r,))
            if r and int(r[0]) == 0:
                break
        except Exception as e:
            log("wal_checkpoint err: %s" % e)
        time.sleep(1)

    try:
        qc = db.execute("PRAGMA quick_check(1)").fetchone()[0]
        log("quick_check: %s" % qc)
    except Exception as e:
        log("quick_check err: %s" % e)
    db.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
