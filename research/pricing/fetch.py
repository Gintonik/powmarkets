import json,sys,os,time,urllib.request,urllib.parse
sys.path.insert(0,os.path.dirname(__file__))
from stations import STATIONS,SEASONS,MODELS
OUT=sys.argv[1]; os.makedirs(OUT,exist_ok=True)
UA={'User-Agent':'pow-markets-research/0.1 (non-commercial)'}
def get(u,tries=4):
    for i in range(tries):
        try: return urllib.request.urlopen(urllib.request.Request(u,headers=UA),timeout=180).read()
        except Exception as e:
            print('retry',i,str(e)[:120],u[:120],flush=True); time.sleep(20*(i+1))
    raise SystemExit('failed '+u)
VARS=[f"snowfall_previous_day{d}" for d in (1,2,3,4)]+[f"precipitation_previous_day{d}" for d in (1,2,3)]+["temperature_2m_previous_day1","snowfall","precipitation","temperature_2m"]
for sid,trip,name,reg,lat,lon,el,off in STATIONS:
    for a,b in SEASONS:
        f=f"{OUT}/snotel_{sid}_{a}.csv"
        if not os.path.exists(f):
            u=f"https://wcc.sc.egov.usda.gov/reportGenerator/view_csv/customSingleStationReport/hourly/start_of_period/{urllib.parse.quote(trip)}%7Cid=%22%22%7Cname/{a},{b}/SNWD::value,TOBS::value,PREC::value"
            open(f,'wb').write(get(u)); print('snotel',sid,a,flush=True); time.sleep(2)
        f=f"{OUT}/fc_{sid}_{a}.json"
        if not os.path.exists(f):
            q=dict(latitude=lat,longitude=lon,elevation=el,start_date=a,end_date=b,hourly=",".join(VARS),models=",".join(MODELS),timezone="UTC")
            open(f,'wb').write(get("https://previous-runs-api.open-meteo.com/v1/forecast?"+urllib.parse.urlencode(q))); print('fc',sid,a,flush=True); time.sleep(15)
print('DONE')
