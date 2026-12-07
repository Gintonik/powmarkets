# station-own history vs region: leave-one-SEASON-out
import csv,sys,os,math,statistics as st
exec(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "analyze2.py")).read().split('methods = [')[0])
res={k:[] for k in ("pooled","region","station_K15","station_K5","fixed0.6")}
for r in R:
    tr=[x for x in R if x["season"]!=r["season"]]
    pooled=st.median(lr(x["obs_mm"],x["fc_mean_mm"]) for x in tr)
    reg=[lr(x["obs_mm"],x["fc_mean_mm"]) for x in tr if x["region"]==r["region"]]
    greg=(len(reg)*st.median(reg)+K*pooled)/(len(reg)+K) if reg else pooled
    sta=[lr(x["obs_mm"],x["fc_mean_mm"]) for x in tr if x["station"]==r["station"]]
    def pr(g): return abs(lr(r["obs_mm"], math.exp(g)*(r["fc_mean_mm"]+10)-10))
    res["pooled"].append(pr(pooled)); res["region"].append(pr(greg))
    for kk,name in ((15,"station_K15"),(5,"station_K5")):
        g=(len(sta)*st.median(sta)+kk*greg)/(len(sta)+kk) if sta else greg
        res[name].append(pr(g))
    res["fixed0.6"].append(pr(math.log(0.6)))
for k,v in res.items(): print(f"{k:12s} typical miss x/÷ {math.exp(st.median(v)):.2f}  mean abs log {st.mean(v):.3f}")
