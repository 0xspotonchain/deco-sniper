#!/bin/bash
# Revive continuous quota sniper for chains not running and not quota-spent.
# No daily reset: quota epoch 2026-12-15 snapshot, cumulative JSONL count.
cd "$HOME/workspace/sniper" || exit 1
python3 - << 'PY' > /tmp/quota-missing.txt
import json, subprocess, pathlib
chains=["arc","robinhood","litvm","velana","dogeos","base-sepolia","op-sepolia","giwa"]
try: st=json.loads(pathlib.Path("volume-logs/quota-continuous-status.json").read_text())
except: st={}
ps=subprocess.run(["ps","aux"],capture_output=True,text=True).stdout
missing=[c for c in chains if st.get(c,{}).get("state")!="quota-spent"
         and f"volume.js --chain={c} " not in ps]
print(",".join(missing))
PY
MISSING=$(cat /tmp/quota-missing.txt)
if [ -n "$MISSING" ]; then
  echo "$(date -u +%FT%TZ) reviving: $MISSING" >> volume-logs/quota-continuous-supervisor.log
  setsid nohup python3 quota-spend.py 2026-12-15 "$MISSING" >> volume-logs/quota-continuous-supervisor.log 2>&1 < /dev/null &
fi
echo "missing=${MISSING:-none}"
