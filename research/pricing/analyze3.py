# Does correcting each model separately (per region) beat one factor on the 4-model mean? leave-one-station-out
import csv,sys,os,math,statistics as st
exec(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "analyze2.py")).read().split('methods = [')[0])
def permodel_mean(train, r):
    vals=[]
    for m in MODELS:
        if r[f"fc_{m}_mm"] is None: continue
        xs=[lr(x["obs_mm"],x[f"fc_{m}_mm"]) for x in train if x["region"]==r["region"] and x[f"fc_{m}_mm"] is not None]
        pool=st.median(lr(x["obs_mm"],x[f"fc_{m}_mm"]) for x in train if x[f"fc_{m}_mm"] is not None)
        g=pool if not xs else (len(xs)*st.median(xs)+K*pool)/(len(xs)+K)
        vals.append(math.exp(g)*(r[f"fc_{m}_mm"]+10)-10)
    return st.mean(vals)
e1=[];e2=[]
for r in R:
    train=[x for x in R if x["station"]!=r["station"]]
    lf,_=fit(train,r)
    band=0  # compare without temp adj for fairness: refit region-only
    pooled=st.median(lr(x["obs_mm"],x["fc_mean_mm"]) for x in train)
    reg=[lr(x["obs_mm"],x["fc_mean_mm"]) for x in train if x["region"]==r["region"]]
    g=pooled if not reg else (len(reg)*st.median(reg)+K*pooled)/(len(reg)+K)
    p1=math.exp(g)*(r["fc_mean_mm"]+10)-10
    p2=permodel_mean(train,r)
    e1.append(abs(lr(r["obs_mm"],p1))); e2.append(abs(lr(r["obs_mm"],p2)))
print("median abs log error: one factor on mean",round(st.median(e1),3),"| per-model factors",round(st.median(e2),3), "n",len(R))
print("typical miss x/÷", round(math.exp(st.median(e1)),2), round(math.exp(st.median(e2)),2))
