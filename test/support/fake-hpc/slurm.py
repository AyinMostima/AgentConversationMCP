#!/usr/bin/env python3
"""A small Slurm for tests: one JSON file and one process group per job."""
import json, os, re, signal, subprocess, sys, time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STATE = os.path.join(ROOT, 'slurm')
os.makedirs(STATE, exist_ok=True)
tool = os.path.basename(sys.argv[0])
args = sys.argv[1:]


def load(i):
    with open(f'{STATE}/{i}.json') as f:
        return json.load(f)


def save(job):
    with open(f"{STATE}/{job['id']}.{os.getpid()}.part", 'w') as f:
        json.dump(job, f)
    os.replace(f"{STATE}/{job['id']}.{os.getpid()}.part", f"{STATE}/{job['id']}.json")


def jobs():
    return sorted((load(n[:-5]) for n in os.listdir(STATE) if n.endswith('.json')), key=lambda j: j['id'])


def opt(*names):
    for i, a in enumerate(args):
        for n in names:
            if a == n:
                return args[i + 1]
            if a.startswith(n + '='):
                return a.split('=', 1)[1]


def options(words):
    return {m[1]: m[2] or '' for m in (re.match(r'--([\w-]+)(?:=(.*))?$', w) for w in words) if m}


def flag(name):
    return os.path.exists(os.path.join(ROOT, name))


def submit_max():
    # How many jobs of the account Slurm takes at a time (file submit_max), each part counted.
    path = os.path.join(ROOT, 'submit_max')
    return int(open(path).read().strip()) if os.path.exists(path) else 500


# What Slurm does not show yet, and a queue that does not answer.
if flag('late') and tool in ('squeue', 'sacct'):
    _jobs = jobs
    jobs = lambda: [j for j in _jobs() if time.time() - j['submitted'] > 8]
if flag('mute') and tool == 'squeue':
    print('slurm_load_jobs error: Unable to contact slurm controller', file=sys.stderr)
    sys.exit(1)
if flag('mute') and tool == 'sacct':
    _books = jobs
    jobs = lambda: [j for j in _books() if j['state'] != 'PENDING']

if tool == 'sbatch' and '--test-only' in args:
    if flag('full'):
        print('allocation failure: Requested node configuration is not available')
        sys.exit(1)
    # When each queue would start it (file starts: "queue time" lines), else a fixed time.
    path = os.path.join(ROOT, 'starts')
    starts = dict(line.split() for line in open(path)) if os.path.exists(path) else {}
    queue = opt('--partition', '-p') or 'cpu'
    print(f"sbatch: Job 999 to start at {(starts.get(queue + ':long') if (opt('--time') or '0-0')[:2] > '3-' else None) or starts.get(queue, '2026-12-20T18:00:11')} using 1 processors on nodes cas001 in partition cpu")
elif tool == 'sbatch':
    if flag('full'):
        print('sbatch: error: Batch job submission failed: Requested node configuration is not available')
        sys.exit(1)
    if sum(1 for j in jobs() if j['state'] in ('PENDING', 'RUNNING')) >= submit_max():
        print('sbatch: error: AssocMaxSubmitJobLimit\nsbatch: error: Batch job submission failed: Job violates accounting/QOS policy (job submit limit, user\'s size and/or time limits)')
        sys.exit(1)
    path = args[-1]
    asked = options(line[8:].strip() for line in open(path) if line.startswith('#SBATCH '))
    # Two handed in at once wait for each other here, as Slurm gives each its own number.
    import fcntl
    lock = open(f'{STATE}/.sbatch.lock', 'w')
    fcntl.flock(lock, fcntl.LOCK_EX)
    i = str(1000 + len({j['id'].split('_')[0] for j in jobs()}))
    cpus = int(asked['nodes']) * int(asked['ntasks-per-node']) * int(asked['cpus-per-task'])
    gpus = int(asked['nodes']) * int(re.search(r'\d+$', asked.get('gres', '0'))[0])
    parts = [f'{i}_{n}' for n in range(*(lambda a, b: (int(a), int(b) + 1))(*asked['array'].split('%')[0].split('-')))] if 'array' in asked else [i]
    for part in parts:
        save(dict(id=part, comment=asked.get('comment', ''), most=int((asked.get('array', '') + '%0').split('%')[1]), queue=asked['partition'], name=asked['job-name'], state='PENDING', cpus=cpus, gpus=gpus, nodes=int(asked['nodes']), mem=asked.get('mem', '4G'), limit=asked['time'], submitted=int(time.time()), start=None, end=None, exit=0, out=asked['output'], batch=path))
        subprocess.Popen([sys.executable, os.path.join(ROOT, 'bin', 'slurm.py'), 'work', part], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    print(i)
    if flag('cutoff'):
        os.remove(os.path.join(ROOT, 'cutoff'))
        sys.stdout.flush()
        # The login shell this was typed into, above the time limit: gone as with a broken line.
        pid = os.getppid()
        while open(f'/proc/{pid}/comm').read().strip() != 'timeout':
            pid = int(open(f'/proc/{pid}/stat').read().rsplit(')', 1)[1].split()[1])
        shell = int(open(f'/proc/{pid}/stat').read().rsplit(')', 1)[1].split()[1])
        os.kill(shell, signal.SIGKILL)
        os.killpg(os.getpgid(pid), signal.SIGKILL)
elif tool == 'slurm.py' and args[0] == 'work':
    i = args[1]
    while flag('hold') or load(i).get('held'):
        if load(i)['state'] == 'CANCELLED':
            sys.exit()
        time.sleep(0.1)
    job = load(i)
    if job['state'] == 'CANCELLED':
        sys.exit()
    base, _, part = i.partition('_')
    with open(job['out'].replace('%a', part), 'w') as out:
        p = subprocess.Popen(['bash', job['batch']], stdout=out, stderr=out, start_new_session=True, env={**os.environ, 'SLURM_JOB_ID': base, 'SLURM_ARRAY_TASK_ID': part})
    job.update(state='RUNNING', start=int(time.time()), pid=p.pid)
    save(job)
    code = p.wait()
    job = load(i)
    if job['state'] == 'RUNNING':
        job['state'] = 'COMPLETED' if code == 0 else 'FAILED'
    job.update(end=int(time.time()) + 1, exit=code)
    save(job)
elif tool == 'squeue':
    wanted = opt('-j')
    if opt('-t') == 'PD':
        print('cpu\ncpu\n64c512g,small')
        sys.exit()
    for j in jobs():
        if (j['state'] not in ('PENDING', 'RUNNING') and opt('-t') != 'all') or (wanted and wanted not in (j['id'], j['id'].split('_')[0])):
            continue
        took = int(time.time()) - (j['start'] or int(time.time()))
        field = {'i': j['id'], 'P': j['queue'], 'T': j['state'], 'C': j['cpus'], 'm': j['mem'], 'b': f"gres/gpu:{j['gpus'] // j['nodes']}" if j['gpus'] else 'N/A', 'M': f'{took // 60}:{took % 60:02}', 'l': re.sub(r'^0-', '', j['limit']), 'V': j['submitted'], 'S': j['start'] or 'N/A', 'D': j['nodes'], 'r': 'Priority' if j['state'] == 'PENDING' else 'None', 'j': j['name'], 'k': j.get('comment', '') or '(null)'}
        print(re.sub(r'%(\w)', lambda m: str(field[m[1]]), opt('-o')))
elif tool == 'sacct':
    wanted = opt('-j')
    for j in jobs():
        if wanted and wanted not in (j['id'], j['id'].split('_')[0]):
            continue
        took = (j['end'] or int(time.time())) - j['start'] if j['start'] else 0
        field = dict(JobID=j['id'], Partition=j['queue'], State=j['state'] + (' by 1000' if j['state'] == 'CANCELLED' else ''), AllocCPUS=j['cpus'], ElapsedRaw=took, AllocTRES=f"billing=1,cpu={j['cpus']}" + (f",gres/gpu={j['gpus']}" if j['gpus'] else ''), Start=j['start'] or 'Unknown', End=j['end'] or 'Unknown', ExitCode=f"{j['exit']}:0", MaxRSS='' if '-X' in args else '2097152K', TotalCPU='00:01.000', NodeList='cas001' if j['start'] else 'None assigned', Submit=j['start'] or 'Unknown', QOS='normal', Timelimit='00:30:00')
        print('|'.join(str(field[k]) for k in opt('-o').split(',')))
elif tool == 'sstat':
    print('|'.join({'JobID': opt('-j').split(',')[0] + '.batch', 'MaxRSS': '1048576K'}[k] for k in opt('-o').split(',')))
elif tool == 'scancel':
    for job in jobs():
        if args[-1] in (job['id'], job['id'].split('_')[0]) and job['state'] in ('PENDING', 'RUNNING'):
            pid = job.get('pid')
            job['state'] = 'CANCELLED'
            save(job)
            if pid:
                os.killpg(pid, signal.SIGTERM)
elif tool == 'scontrol':
    if args[0] == 'update':
        pairs = dict(a.split('=', 1) for a in args[1:])
        job = load(pairs['JobId'])
        if job['state'] != 'PENDING':
            print('slurm_update error: Job is no longer pending execution', file=sys.stderr)
            sys.exit(1)
        job['mem'] = pairs.get('MinMemoryNode', job['mem'])
        job['limit'] = pairs.get('TimeLimit', job['limit'])
        job['queue'] = pairs.get('Partition', job['queue'])
    else:
        job = load(args[1])
        job['held'] = args[0] == 'hold'
    save(job)
elif tool == 'sinfo':
    if '-N' in args and any('CPUsState' in a for a in args):
        # Partition CPUsState Memory AllocMem Gres GresUsed StateCompact, one line per node.
        print('cpu*                30/10/0/40      190000   150000   (null)   gpu:0   mix')
        print('cpu*                0/40/0/40       190000   0        (null)   gpu:0   idle')
        print('huge                80/0/0/80       2900000  2900000  (null)   gpu:0   alloc' if flag('crowded') else 'huge                0/80/0/80       2900000  0        (null)   gpu:0   idle')
        print('64c512g             0/64/0/64       512000   0        (null)   gpu:0   idle')
        print('64c512g             40/24/0/64      512000   300000   (null)   gpu:0   mix')
        print('dgx2                66/30/0/96      1540000  400000   gpu:tesla:16(S:0-1)   gpu:tesla:5(IDX:0-4)   mix')
        print('dgx2                0/0/96/96       1540000  0        gpu:tesla:16   gpu:tesla:0(IDX:N/A)   drain*')
        print('a100                64/0/0/64       512000   512000   gpu:NVlink_A100_40GB:4(S:0-1)   gpu:NVlink_A100_40GB:4(IDX:0-3)   alloc')
    elif '-N' in args:
        print('dgx2 gpu:tesla:16(S:0-1) gpu:tesla:5(IDX:0-4) mix')
        print('dgx2 gpu:tesla:16 gpu:tesla:0(IDX:N/A) drain*')
        print('a100 gpu:NVlink_A100_40GB:4(S:0-1) gpu:NVlink_A100_40GB:4(IDX:0-3) alloc')
    else:
        print('cpu*|up|7-00:00:00|10|mixed|40|160000|(null)|300/100/0/400')
        print('huge|up|2-00:00:00|3|idle|80|2867200|(null)|0/240/0/240')
        print('dgx2|up|3-00:00:00|8|mixed|96|1474560|gpu:tesla:16(S:0-1)|300/468/0/768')
        # One Slurm for both platforms, as it is there.
        print('64c512g|up|7-00:00:00|900|mixed-|64|512000|(null)|50000/7600/0/57600')
        print('a100|up|3-00:00:00|1|allocated|64|512000|gpu:NVlink_A100_40GB:4(S:0-1)|64/0/0/64')
        print('a100|up|3-00:00:00|2|drained*|64|512000|gpu:NVlink_A100_40GB:4|0/0/128/128')
elif tool == 'sacctmgr':
    what = opt('format') or next(a.split('=', 1)[1] for a in args if a.startswith('format='))
    if what == 'DefaultAccount':
        print('acct-test')
    elif what.startswith('Account'):
        print(f'acct-test|debug,normal|500|{submit_max()}|gres/gpu=8')
    else:
        print('|node=0' if flag('arrears') else '|')
        print('tester|')
elif tool == 'sshare':
    print('acct-test||1|0.5|251|0.0|1.0||0.5||')
    print('acct-test|tester|1|0.5|251|0.0|1.0|0.617393|0.5||')
elif tool == 'srun' and '--overlap' in args:
    print('83, 20480, 32768')
elif tool == 'srun':
    with open(os.path.join(ROOT, 'srun.log'), 'a') as f:
        f.write(json.dumps(args) + '\n')
    rest = args[next(n for n, a in enumerate(args) if not a.startswith('--')):]
    sys.exit(subprocess.run(rest).returncode)
