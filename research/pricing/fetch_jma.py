import os,sys,re,time,json,datetime as dt,urllib.request,urllib.parse
OUT=sys.argv[1]; os.makedirs(OUT,exist_ok=True)
UA={'User-Agent':'pow-markets-research/0.1 (non-commercial)'}
def get(u):
    for i in range(4):
        try: return urllib.request.urlopen(urllib.request.Request(u,headers=UA),timeout=60).read()
        except Exception as e: print('retry',e,flush=True); time.sleep(15*(i+1))
    return None
rng=[("2024-02-01","2024-03-31"),("2024-11-15","2025-03-31"),("2025-11-15","2026-03-31"),("2026-11-15","2026-11-30")]
rows=[]
for a,b in rng:
    d=dt.date.fromisoformat(a)
    while d<=dt.date.fromisoformat(b):
        f=f"{OUT}/jma1049_{d}.html"
        if not os.path.exists(f):
            h=get(f"https://www.data.jma.go.jp/stats/etrn/view/hourly_a1.php?prec_no=12&block_no=1049&year={d.year}&month={d.month}&day={d.day}&view=")
            if h: open(f,'wb').write(h)
            time.sleep(3)
        d+=dt.timedelta(days=1)
# forecasts
VARS=[f"snowfall_previous_day{x}" for x in (1,2,3,4)]+[f"precipitation_previous_day{x}" for x in (1,2,3)]+["temperature_2m_previous_day1","snowfall","precipitation","temperature_2m"]
for a,b in [("2024-02-01","2024-04-30"),("2024-11-01","2025-04-30"),("2025-11-01","2026-04-30"),("2026-11-01","2026-11-30")]:
    f=f"{OUT}/fc_12471_{a}.json"
    if not os.path.exists(f):
        q=dict(latitude=43.7533,longitude=142.93,elevation=540,start_date=a,end_date=b,hourly=",".join(VARS),models="ecmwf_ifs025,gfs_seamless,icon_seamless,gem_seamless",timezone="UTC")
        open(f,'wb').write(get("https://previous-runs-api.open-meteo.com/v1/forecast?"+urllib.parse.urlencode(q))); time.sleep(15)
print('DONE')
