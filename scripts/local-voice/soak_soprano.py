"""Silent residency comparison. No audio devices, server, live pipes or audio files."""
import base64
import hashlib
import json
import re
import subprocess
import time
from pathlib import Path

import numpy as np
from scipy.signal import resample_poly

ROOT = Path(__file__).resolve().parent
PROBE = "The build passed. Two jobs are still running. Everything looks healthy."
REPLIES = [
    "I checked the staging deploy and everything looks healthy.",
    "The weather is clear today. The train leaves at noon.",
    "Please check the status of the deployment, and then tell me what happened.",
    "One test failed.\n\nThe other checks passed.\n\nI will look at the report.",
    "The release is ready. We can start when you are ready.",
    "Please read the report and check the results before lunch.",
]


class Probe:
    def __init__(self, name):
        self.name = name
        self.start = time.monotonic()
        self.worker = subprocess.Popen(
            [str(ROOT / "run.sh"), "soprano"], stdin=subprocess.PIPE,
            stdout=subprocess.PIPE, env={"PATH": "/usr/bin:/bin", "PYTHONUTF8":"1"})
        self.rid = 0

    def send(self, **data):
        self.worker.stdin.write((json.dumps(data)+"\n").encode())
        self.worker.stdin.flush()

    def event(self):
        event = json.loads(self.worker.stdout.readline())
        assert event["id"] == self.rid
        return event

    def run(self, text, label, cancel=False):
        self.rid += 1
        t = time.monotonic()
        head, tail = text.split(" ",1)
        self.send(id=self.rid,model="soprano",text=head,more=True)
        self.send(append=self.rid,text=tail,more=cancel)
        chunks = []
        times = []
        while True:
            event = self.event()
            if event.get("done"):
                break
            assert event["format"]=="s16le-mono" and event["sampleRate"]==24000
            data = base64.b64decode(event["audio"],validate=True)
            assert 0<len(data)<=3840 and len(data)%2==0
            times.append(time.monotonic()-t)
            chunks.append(data)
            if cancel and len(chunks)==1:
                self.send(cancel=self.rid)
        audio=b"".join(chunks)
        samples=np.frombuffer(audio,dtype="<i2").astype(float)
        x=samples/32768
        bad=0
        for chunk in chunks:
            a=np.frombuffer(chunk,dtype="<i2").astype(float)/32768
            power=a@a
            diff=np.diff(a)
            tone=False
            if len(a)>=240 and power>len(a)*0.025**2:
                m=a[1:-1]
                y=a[:-2]+a[2:]
                c=m@y
                tone=(diff@diff>1.7*power and power>len(a)*0.16**2) or (c<1.85*(m@m) and y@y-c*c/(m@m)<0.002*power)
            bad+=int(power>len(a)*0.34**2 or np.mean(abs(a)>=32767/32768)>0.01 or tone)
        digest=hashlib.sha256(audio).hexdigest()[:16]
        match=None
        if not cancel:
            pcm=resample_poly(samples,2,3).clip(-32768,32767).astype("<i2")
            self.rid+=1
            self.send(id=self.rid,pcm=base64.b64encode(pcm).decode())
            def words(s):
                return re.findall("[a-z]+",s.lower())
            match=words(self.event()["text"])==words(text)
        stats=subprocess.check_output(["ps","-p",str(self.worker.pid),"-o","rss=,%cpu=,time="],text=True).split()
        print(json.dumps(dict(worker=self.name,pid=self.worker.pid,age=round(time.monotonic()-self.start,2),
            label=label,rssKiB=int(stats[0]),cpu=float(stats[1]),cpuTime=stats[2],digest=digest,
            peak=round(float(abs(x).max()),4),rms=round(float(np.sqrt(np.mean(x*x))),4),
            firstMs=round(times[0]*1000),maxGapMs=round(max(np.diff(times),default=0)*1000),
            seconds=round(len(x)/24000,2),chunks=len(chunks),bad=bad,match=match)),flush=True)

    def close(self):
        self.worker.stdin.close()
        self.worker.wait(timeout=10)


if __name__=="__main__":
    workers=[]
    try:
        for name in ("idle","active"):
            p=Probe(name)
            workers.append(p)
            p.run(PROBE,"cold")
            p.run(PROBE,"warm")
        start=time.monotonic()
        for i in range(36):
            time.sleep(max(0,start+10*i-time.monotonic()))
            if i%3==0:
                p.run(REPLIES[0],"interrupt",True)
            p.run(REPLIES[i%len(REPLIES)],"varied"+str(i%len(REPLIES)))
        time.sleep(max(0,start+360-time.monotonic()))
        for p in workers:
            p.run(PROBE,"resident")
        fresh=Probe("fresh")
        workers.append(fresh)
        fresh.run(PROBE,"cold")
        fresh.run(PROBE,"warm")
    finally:
        for p in workers:
            p.close()
