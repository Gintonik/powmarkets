import os,sys,time,urllib.request,urllib.parse
sys.path.insert(0,os.path.dirname(__file__))
from stations import STATIONS,SEASONS
OUT=sys.argv[1]
UA={'User-Agent':'pow-markets-research/0.1 (non-commercial)'}
for sid,trip,*_ in STATIONS:
    for a,b in SEASONS:
        f=f"{OUT}/wteq_{sid}_{a}.csv"
        if os.path.exists(f) and os.path.getsize(f)>0: continue
        u=f"https://wcc.sc.egov.usda.gov/reportGenerator/view_csv/customSingleStationReport/hourly/start_of_period/{urllib.parse.quote(trip)}%7Cid=%22%22%7Cname/{a},{b}/WTEQ::value"
        for i in range(4):
            try: open(f,'wb').write(urllib.request.urlopen(urllib.request.Request(u,headers=UA),timeout=180).read()); break
            except Exception as e: print('retry',e,flush=True); time.sleep(20*(i+1))
        print('wteq',sid,a,flush=True); time.sleep(2)
print('DONE')
