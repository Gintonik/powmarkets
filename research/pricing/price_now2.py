import json,urllib.request,urllib.parse,csv,math,statistics as st,datetime as dt
UA={'User-Agent':'pow-markets-research/0.1 (non-commercial)'}
def get(base,q): return json.load(urllib.request.urlopen(urllib.request.Request(base+"?"+urllib.parse.urlencode(q),headers=UA),timeout=120))
OVR={"Alyeska":0.85,"Kurodake":1.34}
MK=[dict(name="Alyeska",sid="1103",region="AK-coastal",lat=60.95842,lon=-149.08858,el=457,start="2026-12-02T17:00",days=3,lines=[100,150,200,250,300,350,400]),
    dict(name="Kurodake",sid="12471",region="Hokkaido",lat=43.7533,lon=142.93,el=540,start="2026-12-02T23:00",days=2,lines=[50,100,150,200,250,300])]
DET=["ecmwf_ifs025","gfs_seamless","icon_seamless","gem_seamless"]; ENS=["ecmwf_ifs025","gfs025","icon_seamless","gem_global"]
R=[r for r in csv.DictReader(open('ds.csv')) if r['lead']=='1' and r['obs_mm'] not in ('','None') and r['name']!='Paradise']
def lr(o,f): return math.log((float(o)+10)/(float(f)+10))
def tw(r):
    xs=[float(r[f"twet_{m}"]) for m in DET if r[f"twet_{m}"] not in ('','None')]; return st.mean(xs) if xs else 0
def band(t): return "warm" if t>=0.5 else ("mild" if t>=-1.5 else "cold")
for m in MK:
    s=dt.datetime.fromisoformat(m["start"]); e=s+dt.timedelta(days=m["days"])
    sd=s.date().isoformat(); ed=e.date().isoformat()
    d=get("https://api.open-meteo.com/v1/forecast",dict(latitude=m["lat"],longitude=m["lon"],elevation=m["el"],start_date=sd,end_date=ed,hourly="snowfall,precipitation,temperature_2m,freezing_level_height",models=",".join(DET),timezone="UTC"))
    h=d["hourly"]; ts=[dt.datetime.fromisoformat(x) for x in h["time"]]; idx=[i for i,t in enumerate(ts) if s<t<=e]
    det={}; T=[];W=[]
    for k in DET:
        det[k]=sum(h[f"snowfall_{k}"][i] or 0 for i in idx)*10
        for i in idx:
            p=h[f"precipitation_{k}"][i]; t=h[f"temperature_2m_{k}"][i]
            if p and t is not None: T.append(p*t); W.append(p)
    twet=sum(T)/sum(W) if W else 0
    fz=[h[f"freezing_level_height_{k}"][i] for k in DET for i in idx if h.get(f"freezing_level_height_{k}") and h[f"freezing_level_height_{k}"][i] is not None]
    tmax=max(h[f"temperature_2m_{k}"][i] for k in DET for i in idx if h[f"temperature_2m_{k}"][i] is not None)
    F=st.mean(det.values())
    # ensemble members
    mem={}
    for k in ENS:
        x=get("https://ensemble-api.open-meteo.com/v1/ensemble",dict(latitude=m["lat"],longitude=m["lon"],elevation=m["el"],start_date=sd,end_date=ed,hourly="snowfall",models=k,timezone="UTC"))["hourly"]
        tt=[dt.datetime.fromisoformat(y) for y in x["time"]]; ii=[i for i,t in enumerate(tt) if s<t<=e]
        mem[k]=[sum(x[key][i] or 0 for i in ii)*10 for key in x if key.startswith("snowfall")]
    # factor: station blended with region (K=15), band adjustment, region spread (same window length)
    Rn=[r for r in R if r['n_days']==str(m["days"])]
    pooled=st.median(lr(r['obs_mm'],r['fc_mean_mm']) for r in Rn)
    reg=[lr(r['obs_mm'],r['fc_mean_mm']) for r in Rn if r['region']==m["region"]]
    greg=(len(reg)*st.median(reg)+15*pooled)/(len(reg)+15)
    sta=[lr(r['obs_mm'],r['fc_mean_mm']) for r in Rn if r['station']==m["sid"]]
    gsta=(len(sta)*st.median(sta)+15*greg)/(len(sta)+15)
    b=band(twet); badj=st.median(lr(r['obs_mm'],r['fc_mean_mm']) for r in Rn if band(tw(r))==b)-pooled
    lf=math.log(OVR[m["name"]]) if m["name"] in OVR else gsta+badj
    resid=[x-st.median(reg) for x in reg]
    def P(L):
        tot=0.0
        for k in ENS:
            ms=mem[k]; hit=sum(1 for v in ms for e_ in resid if math.exp(lf+e_)*(v+10)-10>=L)
            tot+=hit/(len(ms)*len(resid))
        return tot/len(ENS)
    def Pdet(L):
        return st.mean(sum(1 for e_ in resid if math.exp(lf+e_)*(v+10)-10>=L)/len(resid) for v in det.values())
    grid=list(range(20,701,10)); ps=[(L,P(L)) for L in grid]
    med=min(ps,key=lambda x:abs(x[1]-0.5))[0]
    print(f"\n== {m['name']} window {s}Z..{e}Z ({m['days']} days)")
    print("det cm:",{k[:5]:round(v/10,1) for k,v in det.items()},"mean",round(F/10,1))
    print("ens members:",{k:len(v) for k,v in mem.items()},"ens mean cm:",{k[:5]:round(st.mean(v)/10,1) for k,v in mem.items()}, "ens p10/p90:",{k[:5]:(round(sorted(v)[len(v)//10]/10,1),round(sorted(v)[9*len(v)//10]/10,1)) for k,v in mem.items()})
    print(f"T wet {twet:.1f}C band {b}; tmax {tmax:.1f}C; freezing level min/median m: {min(fz) if fz else None}/{st.median(fz) if fz else None}")
    print(f"factor: station n={len(sta)} median {math.exp(st.median(sta)) if sta else None:.2f}, region {math.exp(greg):.2f}, blended {math.exp(gsta):.2f}, band adj x{math.exp(badj):.2f} -> f={math.exp(lf):.2f}; spread n={len(resid)}")
    print("line cm -> P(YES) ensemble+spread / det+spread:")
    for L in m["lines"]+[med]: print(f"  {L/10:4.0f} cm: {100*P(L):3.0f}%  / {100*Pdet(L):3.0f}%")
    print("median expected gain (50% line) ~", med/10, "cm; 25-35% lines:", [L/10 for L,p in ps if 0.25<=p<=0.35])
