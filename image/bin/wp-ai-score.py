#!/usr/bin/env python3
"""Workpartner AI daily score collector. Metadata only; message text is never read or stored."""
import argparse, datetime as dt, hashlib, json, os, re, shutil, socket, sqlite3, sys, time
import urllib.request
from pathlib import Path
from statistics import median
from urllib.parse import quote, urlparse
from urllib.request import Request
from urllib.error import HTTPError, URLError
from zoneinfo import ZoneInfo

VERSION = "1.0.0"
DATA_ROOT = Path(os.environ.get("WP_AI_SCORE_DATA", "/data"))
STATE_DIR = DATA_ROOT / ".wp-ai-score"
HISTORY = STATE_DIR / "history.json"
PENDING = STATE_DIR / "pending.json"
SNAPSHOTS = STATE_DIR / "env-snapshots.json"
SESSION_GLOB = os.environ.get("WP_AI_SCORE_SESSION_GLOB", str(DATA_ROOT / ".claude" / "projects" / "*" / "*.jsonl"))
CRON_DB = Path(os.environ.get("WP_AI_SCORE_CRON_DB", str(DATA_ROOT / "aionui-data" / "aionui-backend.db")))
TZ_NAME = os.environ.get("WP_AI_SCORE_TZ", "Asia/Shanghai")

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

def urlopen(req, timeout=10):
    return urllib.request.build_opener(NoRedirect()).open(req, timeout=timeout)

def tz():
    try: return ZoneInfo(TZ_NAME)
    except Exception: return dt.timezone.utc

def now(): return dt.datetime.now(tz())
def parse_ts(value):
    if not value: return None
    if isinstance(value, (int, float)):
        return dt.datetime.fromtimestamp(value / (1000 if value > 10_000_000_000 else 1), dt.timezone.utc)
    s = str(value).strip()
    try:
        parsed = dt.datetime.fromisoformat(s.replace("Z", "+00:00"))
        return parsed.replace(tzinfo=dt.timezone.utc) if parsed.tzinfo is None else parsed
    except Exception:
        try:
            number=float(s)
            if abs(number)>10_000_000_000: number /= 1000
            return dt.datetime.fromtimestamp(number, dt.timezone.utc)
        except Exception: return None

def local_date(value):
    x = parse_ts(value)
    return x.astimezone(tz()).date() if x else None

def load_json(path, default):
    try:
        with path.open(encoding="utf-8") as f: x = json.load(f)
        return x
    except Exception: return default

def save_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + f".{os.getpid()}.tmp")
    with tmp.open("w", encoding="utf-8") as f: json.dump(value, f, ensure_ascii=False, indent=2, sort_keys=True)
    tmp.replace(path)

def is_workday(day):
    s = day.isoformat()
    holidays = {x.strip() for x in os.environ.get("WP_AI_SCORE_HOLIDAYS", "").split(",") if x.strip()}
    workdays = {x.strip() for x in os.environ.get("WP_AI_SCORE_WORKDAYS", "").split(",") if x.strip()}
    return s in workdays or (day.weekday() < 5 and s not in holidays)

def workdays_before(day, count, include=False):
    out=[]; d=day if include else day-dt.timedelta(days=1)
    while len(out)<count:
        if is_workday(d): out.append(d)
        d -= dt.timedelta(days=1)
    return list(reversed(out))

def session_files():
    import glob
    return glob.glob(SESSION_GLOB)

def cron_info(target):
    result = {"cronSuccesses":0,"cron7dTotal":0,"cron7dSuccess":0,"cron7dRate":1.0,"cronTimes":[]}
    if not CRON_DB.exists(): return result
    ok_states={"success","succeeded","completed","ok"}
    con = None
    try:
        uri = "file:" + quote(str(CRON_DB), safe="/") + "?mode=ro"
        con=sqlite3.connect(uri, uri=True); con.row_factory=sqlite3.Row
        tables = con.execute("select name from sqlite_master where type='table' and name='cron_job_runs'").fetchone()
        if not tables: return result
        cols={r[1] for r in con.execute("pragma table_info(cron_job_runs)")}
        started_col = "started_at" if "started_at" in cols else None
        scheduled_col = "scheduled_at" if "scheduled_at" in cols else None
        tscol=next((c for c in ("started_at","scheduled_at","created_at","timestamp") if c in cols), None)
        stcol=next((c for c in ("status","state","result") if c in cols), None)
        if not tscol: return result
        time_fields = [c for c in (started_col, scheduled_col) if c]
        fields=", ".join(f'"{c}"' for c in time_fields)
        if not time_fields: fields=f'"{tscol}"'
        if stcol: fields += f', "{stcol}"'
        rows=con.execute(f"select {fields} from cron_job_runs").fetchall()
        start=target-dt.timedelta(days=6)
        for row in rows:
            values = [row[c] for c in time_fields] if time_fields else [row[0]]
            effective = next((value for value in values if value), None)
            d=local_date(effective)
            if not d or d<start or d>target: continue
            status=str(row[stcol] if stcol else "").lower()
            success=status in ok_states
            if d==target:
                if success: result["cronSuccesses"]+=1
                result["cronTimes"].extend(value for value in values if value)
            result["cron7dTotal"]+=1
            if success: result["cron7dSuccess"]+=1
        result["cron7dRate"] = result["cron7dSuccess"]/result["cron7dTotal"] if result["cron7dTotal"] else 1.0
    except Exception: pass
    finally:
        if con is not None:
            try: con.close()
            except Exception: pass
    return result

def parse_sessions(target, cron_times):
    out={"activePrompts":0,"skillCalls":0,"subagentCalls":0,"toolTotal":0,"toolSuccess":0,"totalTurns":0,"longContextTurns":0}
    scheduled=[]
    for x in cron_times:
        d=parse_ts(x)
        if d: scheduled.append(d.timestamp())
    for fn in session_files():
        seen_skills=set()
        try: f=open(fn, encoding="utf-8")
        except Exception: continue
        with f:
            for line in f:
                try: obj=json.loads(line)
                except Exception: continue
                if not isinstance(obj, dict): continue
                stamp=obj.get("timestamp")
                if local_date(stamp)!=target: continue
                side=obj.get("isSidechain") is True
                msg=obj.get("message") if isinstance(obj.get("message"),dict) else {}
                typ=obj.get("type")
                role=msg.get("role", obj.get("role"))
                # Inspect only the message structure and tool metadata.  The
                # actual message text is never copied into a metric, report,
                # queue, or log.
                content=msg.get("content", obj.get("content", []))
                blocks=content if isinstance(content,list) else []
                if (typ=="user" or role=="user") and not side:
                    only_tool=isinstance(content,list) and bool(blocks) and all(isinstance(b,dict) and b.get("type")=="tool_result" for b in blocks)
                    t=parse_ts(stamp); near=t is not None and any(abs(t.timestamp()-x)<=60 for x in scheduled)
                    if not only_tool and not near: out["activePrompts"]+=1
                if role=="assistant" or typ=="assistant":
                    usage=msg.get("usage")
                    if isinstance(usage,dict):
                        out["totalTurns"]+=1
                        n=sum((int(usage.get(k) or 0) for k in ("input_tokens","cache_creation_input_tokens","cache_read_input_tokens")))
                        if n>150000: out["longContextTurns"]+=1
                    for b in blocks:
                        if not isinstance(b,dict) or b.get("type")!="tool_use": continue
                        name=b.get("name")
                        if name=="Skill":
                            # Every Skill invocation is an asset call.  In
                            # particular, an empty skill name must not make a
                            # later invocation disappear through set dedupe.
                            out["skillCalls"]+=1
                        elif name in ("Read","read_file"):
                            inp=b.get("input") if isinstance(b.get("input"),dict) else {}
                            p=str(inp.get("file_path") or inp.get("path") or "")
                            m=re.search(r"/skills/([^/]+)/SKILL\.md$", p)
                            if m and m.group(1) not in seen_skills: seen_skills.add(m.group(1)); out["skillCalls"]+=1
                        if name in ("Agent","Task"): out["subagentCalls"]+=1
                for b in blocks:
                    if isinstance(b,dict) and b.get("type")=="tool_result":
                        out["toolTotal"]+=1
                        if b.get("is_error") is not True: out["toolSuccess"]+=1
    out["toolSuccessRate"] = out["toolSuccess"]/out["toolTotal"] if out["toolTotal"] else 1.0
    return out

def env_snapshot(day=None):
    day=day or now().date(); peak=0; maxv=0; max_valid=False
    try: peak=int(Path("/sys/fs/cgroup/memory.peak").read_text().strip())
    except Exception: pass
    try:
        raw=Path("/sys/fs/cgroup/memory.max").read_text().strip(); maxv=int(raw) if raw.isdigit() else 0; max_valid=maxv>0
    except Exception: maxv=0
    # An unreadable/"max" cgroup limit gets the conservative result required by
    # the score contract, so a transient cgroup layout cannot deduct points.
    memory_below = True if not max_valid else peak/maxv<0.70
    try:
        vals={}; vals.update(dict(line.split()[:2] for line in Path("/sys/fs/cgroup/memory.events").read_text().splitlines() if len(line.split())>=2)); no_oom=int(vals.get("oom",0))==0 and int(vals.get("oom_kill",0))==0
    except Exception: no_oom=True
    lark=any(os.path.isfile(p) and os.access(p, os.X_OK) for p in (shutil.which("lark-cli") or "", "/usr/local/bin/lark-cli"))
    # `day` is the report key; this field records when the live sample was
    # actually taken, which matters when a historical report is computed now.
    return {"memoryBelow70":memory_below,"noOom":no_oom,"feishuCliOk":lark,"date":now().date().isoformat()}

def snapshot(day=None):
    if os.environ.get("WP_AI_SCORE_ENABLED") == "0": return None
    day=day or now().date(); data=load_json(SNAPSHOTS,{})
    if isinstance(data,list): data={x.get("date"):x for x in data if isinstance(x,dict) and x.get("date")}
    if not isinstance(data, dict): data={}
    key=day.isoformat()
    current=env_snapshot(day)
    previous=data.get(key) if isinstance(data.get(key),dict) else None
    if previous:
        # Memory and OOM evidence is retained at the worst value seen during
        # the day.  The Feishu check follows the same conservative rule.
        merged=dict(previous)
        for field in ("memoryBelow70", "noOom", "feishuCliOk"):
            merged[field]=bool(previous.get(field, True)) and bool(current.get(field, True))
        merged["date"]=current.get("date", now().date().isoformat())
        data[key]=merged
    else:
        data[key]=current
    cutoff=day-dt.timedelta(days=34); data={k:v for k,v in data.items() if k>=cutoff.isoformat()}
    save_json(SNAPSHOTS,data); return data[day.isoformat()]

def linear(x,lo,hi): return 0.0 if x<=lo else 1.0 if x>=hi else (x-lo)/(hi-lo)
def level(total):
    return next((x[1:] for x in ((96,"excellent","极佳"),(81,"good","良好"),(61,"normal","正常"),(41,"low","偏低"),(1,"very_low","很低"),(0,"unused","未使用")) if total>=x[0]),("unused","未使用"))

def compute(day, backfilled=False, history=None, persist_snapshot=True):
    c=cron_info(day); metrics=parse_sessions(day,c["cronTimes"]); snaps=load_json(SNAPSHOTS,{})
    snap=snaps.get(day.isoformat()) if isinstance(snaps,dict) else None
    if not snap:
        if persist_snapshot and os.environ.get("WP_AI_SCORE_ENABLED") != "0":
            snap=snapshot(day)
        else:
            snap=env_snapshot(day)
    snap=snap if isinstance(snap,dict) else {}
    active=metrics["activePrompts"]
    if history is None:
        history=load_json(HISTORY,{})
    records=history if isinstance(history,dict) else {}
    longrate=metrics["longContextTurns"]/metrics["totalTurns"] if metrics["totalTurns"] else 0.0
    common_smooth={"toolTotal":metrics["toolTotal"],"toolSuccess":metrics["toolSuccess"],"toolSuccessRate":metrics["toolSuccessRate"],"cron7dTotal":c["cron7dTotal"],"cron7dSuccess":c["cron7dSuccess"],"cron7dRate":c["cron7dRate"],"longContextTurns":metrics["longContextTurns"],"totalTurns":metrics["totalTurns"],"longContextRate":longrate,"envScore":0,"memoryBelow70":snap.get("memoryBelow70",True),"noOom":snap.get("noOom",True),"feishuCliOk":snap.get("feishuCliOk",True),"envSnapshotDate":snap.get("date",day.isoformat())}
    if active==0:
        usage={"score":0.0,"activePrompts":0,"assetCalls":0,"skillCalls":metrics["skillCalls"],"subagentCalls":metrics["subagentCalls"],"cronSuccesses":c["cronSuccesses"]}
        smooth=dict(common_smooth, score=0.0)
        hist={"score":0.0,"usageMedian10d":None,"usageRatio":1.0,"activeDays10d":0,"workdaysCounted":1,"prev7Avg":None}
        total=0
    else:
        assets=min(metrics["skillCalls"],6)+min(metrics["subagentCalls"],5)+c["cronSuccesses"]
        usage_score=round(25*linear(active,0,15)+25*linear(assets,0,8),1)
        usage={"score":usage_score,"activePrompts":active,"assetCalls":assets,"skillCalls":metrics["skillCalls"],"subagentCalls":metrics["subagentCalls"],"cronSuccesses":c["cronSuccesses"]}
        envscore=(3 if snap.get("memoryBelow70",True) else 0)+(2 if snap.get("noOom",True) else 0)+(3 if snap.get("feishuCliOk",True) else 0)
        smooth_score=round(10*linear(metrics["toolSuccessRate"],.85,.98)+6*linear(c["cron7dRate"],.8,1)+6*(1-linear(longrate,.1,.5))+envscore,1)
        smooth=dict(common_smooth, score=smooth_score, envScore=envscore)
        day_key=day.isoformat()
        prev=[]
        for key in sorted(records):
            if key >= day_key: continue
            try: prior_day=dt.date.fromisoformat(key)
            except ValueError: continue
            if is_workday(prior_day):
                try: prev.append(float(records[key].get("usage",{}).get("score",0)))
                except (TypeError, ValueError): pass
        prev=prev[-10:]
        med=median(prev) if prev else 0
        ratio=usage_score/med if med>0 else 1.0
        win=workdays_before(day,10,True)
        existing=[]
        for candidate in win:
            key=candidate.isoformat()
            if key == day_key: continue  # exclude a stale record on re-compute
            record=records.get(key)
            if isinstance(record,dict): existing.append(record)
        if is_workday(day):
            existing.append({"usage":{"activePrompts":active}})
        active_days=sum(1 for r in existing if r.get("usage",{}).get("activePrompts",0)>=3)
        counted=max(1,len(existing))
        prev7=[]
        for candidate in workdays_before(day,7,False):
            record=records.get(candidate.isoformat())
            if isinstance(record,dict):
                try: prev7.append(float(record.get("total",0)))
                except (TypeError, ValueError): pass
        hist={"score":round(10*linear(ratio,.5,1)+10*linear(active_days/counted,.5,.9),1),"usageMedian10d":med or None,"usageRatio":ratio,"activeDays10d":active_days,"workdaysCounted":counted,"prev7Avg":round(sum(prev7)/len(prev7),1) if prev7 else None}
        rounded_sum=round(usage["score"]+smooth["score"]+hist["score"],1)
        total=max(0,min(100,int(rounded_sum+0.5)))
    lev,lab=level(total); tips=[]
    if active==0: tips.append("昨日未发起主动提问，今天提问满 3 次即可保持有效使用日记录。")
    if not snap.get("feishuCliOk",True): tips.append("飞书工具连接异常，助手状态扣 3 分。可能影响定时任务发飞书消息，建议联系 IT 排查。")
    if not snap.get("memoryBelow70",True) or not snap.get("noOom",True): tips.append("助手内存负载偏高，助手状态有扣分。建议关闭闲置后台任务或联系 IT 调整资源档位。")
    lr=smooth.get("longContextRate",0)
    if lr>.10: tips.append(f"过长对话占比 {round(lr*100,1)}%。换新话题时新开一个对话，响应更快，也更省额度。")
    assets=usage.get("assetCalls",0)
    if assets<8: tips.append(f"AI 资产调用 {assets}/8。把常做的事做成技能或定时任务，这一项就能拿满。")
    if smooth.get("toolSuccessRate",1)<.98: tips.append(f"工具运行成功率 {round(smooth['toolSuccessRate']*100,1)}%。遇到反复报错的任务可换个拆解方式或联系 IT 排查。")
    return {"date":day.isoformat(),"timezone":TZ_NAME,"backfilled":bool(backfilled),"total":total,"level":lev,"levelLabel":lab,"usage":usage,"smoothness":smooth,"history":hist,"tips":tips[:3],"computedAt":dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00","Z")}

def script_hash():
    return hashlib.sha256(Path(__file__).read_bytes()).hexdigest()

def upload(reports, strict=False):
    if not reports: return True
    origin=os.environ.get("PARTNER_GATEWAY_ORIGIN","").rstrip("/")
    try:
        parsed=urlparse(origin)
        hostname=parsed.hostname
    except ValueError:
        return False
    if not hostname or "@" in parsed.netloc: return False
    private_http = (
        hostname in {"127.0.0.1", "localhost", "::1"}
        or re.fullmatch(r"[a-z0-9][a-z0-9-]{0,62}", hostname) is not None
        or any(hostname.endswith(suffix) for suffix in (".svc", ".svc.cluster.local", ".internal", ".local"))
    )
    allowed = parsed.scheme == "https" or (parsed.scheme == "http" and private_http)
    if not allowed: return False
    token_path=Path(os.environ.get("WP_AI_SCORE_TOKEN", str(DATA_ROOT / ".zp-market-token")))
    if not origin or not token_path.is_file():
        return False
    try: token=token_path.read_text().strip()
    except Exception: return False
    body=json.dumps({"scriptVersion":VERSION,"scriptSha256":script_hash(),"reports":reports}).encode()
    req=Request(origin+"/_wp/api/ai-score/report",data=body,headers={"Authorization":"Bearer "+token,"Content-Type":"application/json"},method="POST")
    try:
        with urlopen(req,timeout=10) as r: return 200<=r.status<300
    except HTTPError as exc:
        try: exc.close()
        except Exception: pass
        if strict: raise
        return False
    except Exception:
        if strict: raise
        return False

def _dedupe_reports(reports):
    """Keep one queued report per date, with later calculations winning."""
    by_date={}; without_date=[]
    for report in reports:
        if not isinstance(report,dict): continue
        key=report.get("date")
        if key is None: without_date.append(report)
        else: by_date[str(key)]=report
    return list(by_date.values()) + without_date

def run(args):
    if os.environ.get("WP_AI_SCORE_ENABLED") == "0": return 0
    if not args.dry_run:
        STATE_DIR.mkdir(parents=True,exist_ok=True); snapshot()
    history=load_json(HISTORY,{}); history=history if isinstance(history,dict) else {}
    pending=load_json(PENDING,[]); pending=pending if isinstance(pending,list) else []
    today=now().date(); dates=[]
    if args.date: dates=[dt.date.fromisoformat(args.date)]
    else: dates=workdays_before(today,args.backfill_days,False)
    latest_previous=workdays_before(today,1,False)[-1]
    reports=[]
    for d in dates:
        if not is_workday(d): continue
        if not args.date and d.isoformat() in history: continue
        rep=compute(d, backfilled=(d < latest_previous), history=history, persist_snapshot=not args.dry_run)
        history[d.isoformat()]=rep; reports.append(rep)
    # retry queued reports first
    queued=[r for r in pending if isinstance(r,dict)]
    to_send=_dedupe_reports(queued+reports)
    if not args.no_upload and not args.dry_run:
        ok=upload(to_send,args.strict)
        if ok: pending=[]
        else: pending=to_send
    if not args.dry_run:
        save_json(HISTORY,{k:v for k,v in history.items() if k>= (today-dt.timedelta(days=89)).isoformat()})
        save_json(PENDING,_dedupe_reports(pending))
    if args.dry_run: print(json.dumps(reports,ensure_ascii=False,indent=2))
    return 0

def hostname_offset(hostname=None, modulo=10):
    """Return a stable per-host minute offset without exposing the hostname."""
    name = hostname or socket.gethostname()
    digest = hashlib.sha256(str(name).encode("utf-8", "replace")).digest()
    return int.from_bytes(digest[:4], "big") % modulo

def daemon_windows(moment=None, hostname=None):
    """Return daemon actions eligible at a local time, suitable for testing."""
    current = moment or now()
    if current.tzinfo is None:
        current = current.replace(tzinfo=tz())
    current = current.astimezone(tz())
    if not is_workday(current.date()):
        return ()
    minute = current.hour * 60 + current.minute
    early_start = 60 + hostname_offset(hostname, 10)
    morning_start = 8 * 60 + 30 + hostname_offset(hostname, 5)
    windows = []
    if early_start <= minute < 80:
        windows.append("early")
    if morning_start <= minute < 8 * 60 + 45:
        windows.append("morning")
    if 12 * 60 <= minute < 12 * 60 + 15:
        windows.append("noon")
    if 17 * 60 + 30 <= minute < 17 * 60 + 45:
        windows.append("evening")
    return tuple(windows)

def daemon():
    if os.environ.get("WP_AI_SCORE_ENABLED") == "0": return 0
    last={}
    last_upload=None
    while True:
        try:
            n=now()
            if n.tzinfo is None: n=n.replace(tzinfo=tz())
            n=n.astimezone(tz()); date_key=n.strftime("%Y-%m-%d")
            # Retain only a small amount of daily deduplication state.
            cutoff=n.date()-dt.timedelta(days=2)
            for key in list(last):
                try:
                    if dt.date.fromisoformat(key[:10]) < cutoff: del last[key]
                except (ValueError, TypeError): del last[key]
            windows = daemon_windows(n)
            for window in ("early", "morning"):
                key = date_key + "-" + window
                if window in windows and key not in last:
                    run(argparse.Namespace(date=None,backfill_days=1,no_upload=False,dry_run=False,strict=False)); last[key] = 1
            for window in ("noon", "evening"):
                key = date_key + "-" + window
                if window in windows and key not in last:
                    snapshot(); last[key] = 1
            mono=time.monotonic()
            if last_upload is None or mono-last_upload >= 600:
                p=load_json(PENDING,[])
                if p and upload(p): save_json(PENDING,[])
                last_upload=mono
        except Exception as exc:
            print("ai-score daemon warning: "+str(exc)[:160],file=sys.stderr)
        finally:
            time.sleep(60)

def main():
    p=argparse.ArgumentParser(); sub=p.add_subparsers(dest="cmd",required=True)
    r=sub.add_parser("run"); r.add_argument("--date"); r.add_argument("--backfill-days",type=int,default=10); r.add_argument("--no-upload",action="store_true"); r.add_argument("--dry-run",action="store_true"); r.add_argument("--strict",action="store_true")
    sub.add_parser("snapshot"); sub.add_parser("daemon")
    a=p.parse_args()
    if a.cmd=="run": return run(a)
    if a.cmd=="snapshot": snapshot(); return 0
    return daemon()
if __name__=="__main__":
    try: raise SystemExit(main())
    except Exception as e:
        print("ai-score warning: "+str(e),file=sys.stderr); raise SystemExit(0)
