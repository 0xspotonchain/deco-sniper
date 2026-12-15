#!/usr/bin/env python3
"""Spend-target sniper: actually spend 25% native gas quota/chain/day.
Testnet only. Parallel chains, chunk 500, resume from today's JSONL (gas already
spent counts toward quota), --max-gas = remaining quota (hard cap, never exceed).
Feasible chains run until quota spent; huge chains run continuous chunks non-stop across days until quota spent;
NO daily reset (deco 2026-12-15). Cumulative count across all JSONL dates >= start.
per chunk. 2026-12-15 caps = original 02:10 snapshot (record file), so today's
already-spent gas is credited, not double-counted.
Usage: quota-spend.py [YYYY-MM-DD] [chain,chain]
"""
import json, os, subprocess, sys, threading, time, urllib.request
from datetime import datetime, timezone, timedelta
from pathlib import Path
HOME=Path.home(); SNIPER=HOME/"workspace/sniper"; LOGS=SNIPER/"volume-logs"
BURNER="0xF1d949ed9B0b62508203AB0B91Bf01E73309Ad31"
CHAINS={
 "arc":dict(chainId=5042002,rpc="https://rpc.testnet.arc.io",sym="USDC",explorer="https://explorer.testnet.arc.io/tx/"),
 "robinhood":dict(chainId=46630,rpc="https://rpc.testnet.chain.robinhood.com/rpc",sym="ETH",explorer="https://explorer.testnet.chain.robinhood.com/tx/"),
 "litvm":dict(chainId=4441,rpc="https://rpc.testnet.liteforge.zeeve.net/",sym="zkLTC",explorer="https://explorer.testnet.liteforge.zeeve.net/tx/"),
 "velana":dict(chainId=484148,rpc="https://velanachain.com/rpc",sym="VELA",explorer="https://velanachain.com/explorer/#/tx/"),
 "dogeos":dict(chainId=6281971,rpc="https://rpc.testnet.dogeos.com",sym="DOGE",explorer="https://blockscout.testnet.dogeos.com/tx/"),
 "base-sepolia":dict(chainId=84532,rpc="https://sepolia.base.org",sym="ETH",explorer="https://sepolia.basescan.org/tx/"),
 "op-sepolia":dict(chainId=11155420,rpc="https://sepolia.optimism.io",sym="ETH",explorer="https://sepolia-optimism.etherscan.io/tx/"),
 "giwa":dict(chainId=91342,rpc="https://sepolia-rpc.giwa.io",sym="ETH",explorer="https://sepolia-explorer.giwa.io/tx/"),
}
# 2026-12-15 02:10 GMT+7 snapshot caps (25% native) from daily-10k-record
CAPS_20261215={"arc":1669.45,"robinhood":0.001824,"litvm":0.3225,"velana":69.155,"dogeos":17.374,"base-sepolia":0.002013,"op-sepolia":0.002185,"giwa":0.0009985}
def jkt(): return datetime.now(timezone.utc)+timedelta(hours=7)
def rpc(url,method,params):
    req=urllib.request.Request(url,data=json.dumps({"jsonrpc":"2.0","id":1,"method":method,"params":params}).encode(),headers={"Content-Type":"application/json","User-Agent":"Mozilla/5.0"})
    last=None
    for i in range(6):
        try:
            with urllib.request.urlopen(req,timeout=30) as r: d=json.load(r)
            break
        except Exception as e: last=e; time.sleep(3*(i+1))
    else: raise last
    if "error" in d: raise RuntimeError(str(d["error"]))
    return d["result"]
def count(date,chain):
    buys=txs=gas=0; first=last=None
    for f in sorted(LOGS.glob(f"*-{chain}.jsonl")):
        if f.name[:10] < date: continue
        for line in f.read_text(errors="ignore").splitlines():
            try: x=json.loads(line)
            except: continue
            if x.get("status")!="confirmed": continue
            txs+=1; gas+=int(x.get("gasUsed",0))*int(x.get("gasPrice",0))
            first=first or x.get("txHash"); last=x.get("txHash")
            if x.get("side")=="buy": buys+=1
    return buys,txs,gas,first,last
status={}; lock=threading.Lock()
def save(date):
    with lock:
        f=LOGS/"quota-continuous-status.json"
        try: disk=json.loads(f.read_text())
        except: disk={}
        disk.update(status); status.update(disk)
        f.write_text(json.dumps(disk,indent=2))
def run_chain(date,name,cfg):
    try:
        cid=int(rpc(cfg["rpc"],"eth_chainId",[]),16)
        if cid!=cfg["chainId"]: raise RuntimeError(f"chainId {cid}!={cfg['chainId']}")
        bal=int(rpc(cfg["rpc"],"eth_getBalance",[BURNER,"latest"]),16)
        prev=status.get(name,{})
        if date=="2026-12-15": cap=int(CAPS_20261215[name]*1e18)
        elif prev.get("capWei"): cap=int(prev["capWei"])
        else: cap=bal//4
        buys,txs,gas,first,last=count(date,name)
        status[name]=dict(state="running",quotaWei=str(cap),quotaNative=cap/1e18,sym=cfg["sym"],chainId=cid,
            startBuys=buys,buys=buys,txs=txs,gasWei=str(gas),gasNative=gas/1e18,
            pctQuota=round(gas/cap*100,4) if cap else 0,balanceNative=bal/1e18,
            firstTx=first,lastTx=last,explorer=cfg["explorer"],updated=jkt().isoformat())
        save(date); print(f"[{name}] quota {cap/1e18} {cfg['sym']} spent {gas/1e18} ({gas/cap*100:.3f}%) buys={buys} bal={bal/1e18}",flush=True)
        stalls=0
        while gas<cap:
            if name=="arc":
                gp=int(rpc(cfg["rpc"],"eth_gasPrice",[]),16)
                if gp>100_000_000_000: raise RuntimeError(f"Arc gas {gp/1e9} gwei >100 guard")
            per=gas/buys if buys and gas else 0
            est=int((cap-gas)/per) if per else 500
            chunk=max(1,min(500,est)) if est>0 else 1
            remaining=(cap-gas)/1e18
            cmd=["node","volume.js",f"--chain={name}",f"--rounds={chunk}",f"--max-gas={remaining:.18f}","--live"]
            env={**os.environ,"NODE_USE_ENV_PROXY":"1"}
            with open(LOGS/f"{jkt().strftime(chr(37)+'Y-%m-%d')}-{name}-quota.log","a") as lf:
                lf.write(f"\n=== {jkt().isoformat()} {' '.join(cmd)}\n"); lf.flush()
                rc=subprocess.run(cmd,cwd=SNIPER,env=env,stdout=lf,stderr=subprocess.STDOUT,timeout=14400).returncode
            nbuys,ntxs,ngas,first,last=count(date,name)
            print(f"[{name}] chunk{chunk} rc={rc} buys={nbuys} txs={ntxs} gas={ngas/1e18:.9f}/{cap/1e18} ({ngas/cap*100:.3f}% quota)",flush=True)
            if nbuys==buys and ngas==gas:
                stalls+=1
                if stalls>=3: raise RuntimeError(f"no progress 3 chunks rc={rc}")
                time.sleep(30)
            else: stalls=0
            buys,txs,gas=nbuys,ntxs,ngas
            try: bal=int(rpc(cfg["rpc"],"eth_getBalance",[BURNER,"latest"]),16)
            except: pass
            status[name].update(buys=buys,txs=txs,gasWei=str(gas),gasNative=gas/1e18,
                pctQuota=round(gas/cap*100,4),balanceNative=bal/1e18,firstTx=first,lastTx=last,updated=jkt().isoformat())
            save(date)
            # quota effectively spent when next round would breach: volume.js stops itself;
            # if remaining < 2x per-round gas, call it complete
            if per and (cap-gas) < per*2:
                break
        status[name].update(state="quota-spent",buys=buys,txs=txs,gasWei=str(gas),gasNative=gas/1e18,
            pctQuota=round(gas/cap*100,4),firstTx=first,lastTx=last,updated=jkt().isoformat()); save(date)
        print(f"[{name}] QUOTA SPENT buys={buys} gas={gas/1e18}/{cap/1e18}",flush=True)
    except Exception as e:
        buys,txs,gas,first,last=count(date,name)
        status.setdefault(name,{}).update(state="failed",error=str(e),buys=buys,txs=txs,gasWei=str(gas),
            gasNative=gas/1e18,firstTx=first,lastTx=last,updated=jkt().isoformat())
        save(date); print(f"[{name}] FAILED {e} buys={buys}",flush=True)
def main():
    date=sys.argv[1] if len(sys.argv)>1 else jkt().strftime("%Y-%m-%d")
    only=sys.argv[2].split(",") if len(sys.argv)>2 else None
    chains={k:v for k,v in CHAINS.items() if not only or k in only}
    LOGS.mkdir(parents=True,exist_ok=True)
    sf=LOGS/"quota-continuous-status.json"
    if sf.exists():
        try: status.update(json.loads(sf.read_text()))
        except: pass
    lockf=LOGS/f"quota-continuous{'-'+'-'.join(chains) if only else ''}.lock"
    try: fd=os.open(lockf,os.O_CREAT|os.O_EXCL|os.O_WRONLY); os.write(fd,str(os.getpid()).encode())
    except FileExistsError: print("already running/locked",lockf); return 2
    try:
        ts=[threading.Thread(target=run_chain,args=(date,n,c),daemon=True) for n,c in chains.items()]
        [t.start() for t in ts]; [t.join() for t in ts]
        print("QUOTA RUN DONE",date,json.dumps({k:(v.get('state'),v.get('buys'),v.get('pctQuota')) for k,v in status.items()}))
        return 0
    finally:
        try: os.unlink(lockf)
        except: pass
if __name__=="__main__": sys.exit(main())
