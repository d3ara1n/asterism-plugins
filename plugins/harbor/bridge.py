"""One serial Harbor job per process. stdout is reserved for framed desktop events."""
import asyncio
import json
import sys
from importlib.metadata import version
from pathlib import Path
from uuid import UUID

from harbor.agents.base import BaseAgent
from harbor.job import Job
from harbor.models.trajectories.trajectory import Trajectory
from harbor.models.job.config import DatasetConfig, JobConfig

ROOT = Path.home() / 'asterism-eval' / 'jobs'
DATASET = 'terminal-bench/terminal-bench-2-1'
REVISION = 'sha256:7d7bdc1cbedad549fc1140404bd4dc45e5fd0ea7c4186773687d177ad3a0699a'
HELLO = 'sha256:38d7a077f07fbee8efc78db5dec9a72f82e727510ad1dcfeac0b55fa845256b7'
PILOT = {'write-compressor', 'log-summary-date-ranges', 'regex-log'}


def emit(kind, **fields):
    print(json.dumps(dict(kind=kind, **fields)), file=sys.__stdout__, flush=True)


class DesktopAgent(BaseAgent):
    inbox = asyncio.Queue()
    current = None

    @staticmethod
    def name():
        return 'asterism'

    def version(self):
        return '0.2.0'

    async def setup(self, environment):
        pass

    async def run(self, instruction, environment, context):
        trial = str(self.context_id)
        DesktopAgent.current = trial
        emit('start', trial=trial, instruction=instruction)
        try:
            while True:
                request = await self.inbox.get()
                if request['trial'] != trial:
                    continue
                if request['kind'] == 'finish':
                    steps = request.pop('steps')
                    trace = Trajectory.model_validate(dict(session_id=request['session'],
                        agent=dict(name=self.name(), version=self.version(), model_name=self.model_name),
                        steps=[dict(step_id=1, source='user', message=instruction), *steps]))
                    (self.logs_dir / 'trajectory.json').write_text(trace.model_dump_json(exclude_none=True))
                    (self.logs_dir / 'desktop.json').write_text(json.dumps(request))
                    if request['reason'] != 'completed':
                        raise RuntimeError('Desktop agent: ' + request['reason'])
                    return
                if request['kind'] != 'exec':
                    raise ValueError('Unknown operation')
                try:
                    result = await environment.exec(command=request['command'])
                    emit('exec', id=request['id'], stdout=(result.stdout or '')[:16000],
                         stderr=(result.stderr or '')[:16000], exitCode=result.return_code)
                except Exception as error:
                    emit('error', id=request['id'], message=str(error))
        finally:
            DesktopAgent.current = None
            emit('end', trial=trial)


async def plan(options):
    suite = options['suite']
    if suite == 'check':
        return dict(tasks=[dict(name='hello-world/hello-world', ref=HELLO)],
                    environment_build_timeout_multiplier=options['limits']['build'],
                    agent_timeout_multiplier=options['limits']['agent'],
                    verifier_timeout_multiplier=options['limits']['verifier']), {'hello-world': HELLO}
    if suite not in ('pilot', 'full'):
        raise ValueError('Unknown suite')
    dataset = DatasetConfig(name=DATASET, ref=REVISION)
    tasks = await dataset.get_task_configs()
    manifest = {t.name.split('/')[-1]: t.ref for t in tasks}
    if len(manifest) != 89 or dataset.ref != REVISION:
        raise ValueError('Unexpected Terminal-Bench revision')
    if suite == 'pilot':
        # The registry filters on package IDs. Preserve canonical names and refs.
        selected = [t for t in tasks if t.name.split('/')[-1] in PILOT]
        return dict(tasks=selected), {key: manifest[key] for key in PILOT}
    return dict(datasets=[dataset], n_samples=5), manifest


async def evaluate(options):
    name = options['job']
    if name != 'desktop-' + str(UUID(name.removeprefix('desktop-'))):
        raise ValueError('Invalid job identity')
    if version('harbor') != '0.28.0':
        raise RuntimeError('Expected Harbor 0.28.0')
    spec, manifest = await plan(options)
    directory = ROOT / name
    config = JobConfig(job_name=name, jobs_dir=ROOT, quiet=True, n_concurrent_trials=1,
                       agents=[dict(import_path='__main__:DesktopAgent', model_name=options['model'])],
                       environment=dict(type='docker'), **spec)
    emit('plan', revision=HELLO if options['suite'] == 'check' else REVISION,
         manifest=manifest, directory=str(directory))
    job = await Job.create(config)
    if len(job) != len(manifest) * config.n_samples:
        raise ValueError('Unexpected trial count')

    async def begin(event):
        emit('begin', trial=str(event.trial_id), task=event.task_name.split('/')[-1])

    async def finished(event):
        result = event.result
        error = result.exception_info
        verifier = result.verifier_result
        reward = verifier.rewards.get('reward') if result.reward_valid and verifier else None
        emit('scored', trial=str(event.trial_id), task=event.task_name.split('/')[-1],
             reward=reward, error=error.exception_type if error else None,
             path=str(directory / result.trial_name / 'result.json'))

    job.on_trial_started(begin)
    job.on_trial_ended(finished)
    await job.run()
    emit('done')


async def main():
    reader = asyncio.StreamReader(limit=64 * 1024 * 1024)
    transport, _ = await asyncio.get_running_loop().connect_read_pipe(
        lambda: asyncio.StreamReaderProtocol(reader), sys.stdin)
    work = asyncio.create_task(evaluate(json.loads(await reader.readline())))

    async def listen():
        while line := await reader.readline():
            request = json.loads(line)
            if request['kind'] == 'cancel':
                break
            if request['trial'] == DesktopAgent.current:
                await DesktopAgent.inbox.put(request)
        work.cancel()

    listener = asyncio.create_task(listen())
    try:
        await work
    finally:
        listener.cancel()
        transport.close()


if __name__ == '__main__':
    sys.stdout = sys.stderr
    try:
        asyncio.run(main())
    except asyncio.CancelledError:
        emit('cancelled')
    except Exception as error:
        emit('failure', code=type(error).__name__, message=str(error))
        raise
