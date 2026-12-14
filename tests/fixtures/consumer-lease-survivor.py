"""Synthetic Linux crash fixture. No source, toolchain or runtime admission."""
import ctypes
import fcntl
import os
import pathlib
import select
import signal
import subprocess
import sys
import tempfile
import time

node, module, observer = sys.argv[1:]
if ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0) != 0:
    raise OSError(ctypes.get_errno(), 'subreaper unavailable')

with tempfile.TemporaryDirectory(prefix='w21-adapter-survivor-') as temporary:
    repo = pathlib.Path(temporary) / 'repo'
    repo.mkdir()
    subprocess.run(['/usr/bin/git', 'init', '-q', str(repo)], check=True, capture_output=True)
    lock = repo / '.git/codex-workspace-lifecycle.lock'
    held = open(lock, 'w', encoding='utf8')
    fcntl.flock(held, fcntl.LOCK_SH)
    inert_gh = pathlib.Path(temporary) / 'unused-gh'
    inert_gh.write_text('#!/bin/sh\nexit 0\n', encoding='utf8')
    inert_gh.chmod(0o700)
    env = {key: value for key, value in os.environ.items()
           if not key.startswith('GIT_') and key not in ('NODE_OPTIONS', 'NODE_PATH')}
    env.update(W16_ROOT=str(repo), W16_FD=str(held.fileno()), W16_GH=str(inert_gh))
    script = f'''import {{createLeaseCommandExecutor}} from {module!r};
import {{observeConsumerToolFile}} from {observer!r};
const root=process.env.W16_ROOT;
const exec=await createLeaseCommandExecutor({{leaseFd:+process.env.W16_FD,root,
  tools:{{git:await observeConsumerToolFile('/usr/bin/git'),gh:await observeConsumerToolFile(process.env.W16_GH)}},
  environment:{{PATH:'/usr/bin:/bin'}}}});
console.log('READY');
await exec('git',['-C',root,'-c','alias.survivor=!exec /bin/sleep 30','survivor'],
  {{cwd:root,encoding:'utf8',timeout:30000,maxBuffer:1048576,windowsHide:true}});
'''
    parent = subprocess.Popen([node, '--input-type=module', '-e', script], env=env,
                              pass_fds=(held.fileno(),), stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, text=True, start_new_session=True)
    try:
        readable, _, _ = select.select([parent.stdout, parent.stderr], [], [], 8)
        ready = parent.stdout.readline().strip() if parent.stdout in readable else None
        if ready != 'READY':
            code = parent.poll()
            details = parent.stderr.read().strip() if code is not None else ''
            raise RuntimeError(f'adapter did not start (exit={code}): {details}')
        gitpid = None
        for _ in range(500):
            try:
                children = pathlib.Path(f'/proc/{parent.pid}/task/{parent.pid}/children').read_text().split()
                for child in children:
                    if os.path.realpath(f'/proc/{child}/exe') == '/usr/bin/git':
                        gitpid = int(child)
                        break
            except (FileNotFoundError, ProcessLookupError):
                pass
            if gitpid is not None:
                break
            time.sleep(.02)
        if gitpid is None or not os.path.samefile(f'/proc/{gitpid}/fd/3', lock):
            raise RuntimeError('stock Git lease descriptor was not observed')
        held.close()
        parent.kill()
        parent.wait(timeout=5)
        with open(lock, 'r+', encoding='utf8') as other:
            try:
                fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                print('lease-retained-after-parent-kill')
            else:
                raise RuntimeError('surviving Git did not retain lease')
    finally:
        if not held.closed:
            held.close()
        if parent.poll() is None:
            parent.kill()
            parent.wait()
        try:
            os.killpg(parent.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            try:
                child, _ = os.waitpid(-1, os.WNOHANG)
                if child == 0:
                    time.sleep(.05)
            except ChildProcessError:
                break
        else:
            try:
                os.killpg(parent.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            while True:
                try:
                    os.waitpid(-1, 0)
                except ChildProcessError:
                    break
    with open(lock, 'r+', encoding='utf8') as other:
        fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
        print('lease-released-after-descendant-exit')
