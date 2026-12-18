# 수집 기록 분석: 노선·출발시각별로 주요 정류장 통과까지 걸린 분
# 쓰는 법: 폴더에 exp.csv(/collect/export?names=0)와 r_<routeId>.json(/route?id=...)을 받아 두고
#   python3 tools/analyze.py <폴더>
import csv, json, sys, statistics as S, datetime as D, glob, collections
base = sys.argv[1]
RID = {'7-4':'240000048','7-5':'240000049','7-8':'240000087','77-8':'240000153','77-1':'240000160','77-5':'240000161','77-10':'240000162'}
# 시간표 (터미널 출발)
SCHED = {
 '7-5':['07:00','09:40','11:00','12:30','14:00','18:30'], '77-5':['16:00'], '77-1':['07:35'], '77-10':['17:20'],
 '7-4':['07:50','09:20','11:00','13:00','16:00','17:00','18:00','19:00'],
 '7-8':['10:30','15:00','16:30','20:00','21:00'], '77-8':['08:30','12:00','14:00'],
}
# 7-8/77-8 은 터미널 출발 시간표 외 다른 회차도 있을 수 있음 → 관측으로 확인
def hm(s): h,m=s.split(':'); return int(h)*60+int(m)
def fm(m): return '%02d:%02d'%(m//60,m%60)
stations = {}
for r,i in RID.items():
    d=json.load(open(f'{base}/r_{i}.json')); stations[r]=d['stations']
rows = collections.defaultdict(list)
for x in csv.DictReader(open(f'{base}/exp.csv', encoding='utf-8-sig')):
    if x['route'] not in RID: continue
    rows[(x['day'],x['route'],x['plate'])].append((hm(x['time']), int(x['seq']), x['state']))
runs=[]
for (day,route,plate),L in rows.items():
    L.sort(); n=len(stations[route]); turn=[s['seq'] for s in stations[route] if s['turn']][0]
    cur=[]
    for t,seq,st in L:
        if cur and (seq < cur[-1][1]-2 or t-cur[-1][0]>40):
            runs.append((day,route,plate,cur)); cur=[]
        cur.append((t,seq,st))
    if cur: runs.append((day,route,plate,cur))
good=[]
for day,route,plate,c in runs:
    turn=[s['seq'] for s in stations[route] if s['turn']][0]
    seqs=[s for _,s,_ in c]
    if max(seqs)<=turn or min(seqs)>8: continue    # 완주하지 않은 조각 / 운행 끝나고 서 있는 차
    # 서 있는 샘플 제거: 처음 저속 구간(같은 seq 반복) 중 출발 전 대기
    good.append((day,route,plate,c))
def pass_time(c, seq):
    # seq 정류장을 지난 시각 추정
    exact=[t for t,s,st in c if s==seq]
    if exact: return min(exact) if True else None
    before=[t for t,s,_ in c if s<seq]; after=[t for t,s,_ in c if s>seq]
    if before and after and min(after)-max(before)<=8: return (max(before)+min(after))/2
    return None
WD = lambda day: D.date.fromisoformat(day).weekday()
out=collections.defaultdict(lambda: collections.defaultdict(list))
detail=[]
for day,route,plate,c in good:
    st=stations[route]
    # 기점 출발 추정: seq<=2 마지막 시각 또는 seq 3 통과 시각 - 2
    keyseq={}
    for s in st:
        keyseq.setdefault(s['no'],[]).append(s['seq'])
    t3=pass_time(c,3)
    if t3 is None: continue
    cand=[d for d in map(hm,SCHED[route]) if -10 <= t3-d <= 25]
    if not cand: 
        detail.append((day,route,plate,'unsched',fm(int(t3)))); continue
    dep=min(cand,key=lambda d:abs(t3-d-3))
    rec={'day':day,'wd':WD(day),'dep':fm(dep)}
    for no,label in [('45928','용문역↑'),('45214','정육점↑'),('45242','덕촌1리↑'),('45871','마을회관↑'),('45872','마을회관↓'),('45224','축협↓'),('45213','정육점↓')]:
        seqs=keyseq.get(no,[])
        if not seqs: continue
        sq = seqs[0] if label.endswith('↑') else seqs[-1]
        if label.endswith('↓') and no in ('45224','45213') and sq < 10: continue
        if label.endswith('↑') and no in ('45224','45213'): continue
        p=pass_time(c,sq)
        if p is not None: rec[label]=round(p-dep,1)
    out[(route,fm(dep))]['n'].append(rec)
    detail.append((day,route,plate,fm(dep),rec))
import itertools
pairs=[('마을회관↓','축협↓'),('마을회관↓','정육점↓'),('용문역↑','마을회관↑'),('정육점↑','마을회관↑'),('용문역↑','덕촌1리↑'),('정육점↑','마을회관↓')]
agg=collections.defaultdict(list)
for k,v in out.items():
    for r in v['n']:
        for a,b in pairs:
            if a in r and b in r and r[b]-r[a]>0: agg[(k[0],a,b)].append(round(r[b]-r[a],1))
for k in sorted(agg): print('DIFF',k,sorted(agg[k]))
print()
for k in sorted(out, key=lambda k:(k[0],hm(k[1]))):
    recs=out[k]['n']
    labels=[l for l in ['용문역↑','정육점↑','덕촌1리↑','마을회관↑','마을회관↓','축협↓','정육점↓'] if any(l in r for r in recs)]
    line=f"{k[0]:5} {k[1]} n={len(recs)} "
    for l in labels:
        v=sorted(r[l] for r in recs if l in r)
        line+=f"| {l} {v} "
    print(line)
print()
for d in detail:
    if d[3]=='unsched': print('UNSCHED',d)
