"""Exercise admission with concurrent attempts and the real event loop."""

import asyncio
import time

import pytest

from paired_evals import Throttled
from paired_evals.recovery import TrialAdmission


def test_rejected_wave_cuts_capacity_then_success_restores_parallelism() -> None:
    """A fully rejected burst admits a probe, then grows by one slot per successful window."""

    async def scenario() -> None:
        admission = TrialAdmission(4)
        burst = asyncio.Barrier(4)
        rejected: list[float] = []
        launched: asyncio.Queue[tuple[float, asyncio.Event]] = asyncio.Queue()
        calls = 0

        async def attempt() -> None:
            nonlocal calls
            calls += 1
            if calls <= 4:
                await burst.wait()
                rejected.append(time.monotonic())
                raise Throttled(0.1)
            release = asyncio.Event()
            launched.put_nowait((time.monotonic(), release))
            await release.wait()

        async with asyncio.timeout(5), asyncio.TaskGroup() as group:
            for _ in range(4):
                group.create_task(admission.run("account", attempt))
            first, release = await launched.get()
            assert first - max(rejected) >= 0.1
            with pytest.raises(TimeoutError):
                await asyncio.wait_for(launched.get(), 0.2)
            release.set()
            _, other = await launched.get()
            _, third = await launched.get()
            with pytest.raises(TimeoutError):
                await asyncio.wait_for(launched.get(), 0.2)
            other.set()
            _, fourth = await launched.get()
            third.set()
            fourth.set()
        assert calls == 8

    asyncio.run(scenario())


def test_partial_rejection_requires_a_successful_probe_before_more_launches() -> None:
    """Older successes do not release another wave before the account proves recovery."""

    async def scenario() -> None:
        width = 36
        admission = TrialAdmission(width)
        burst = asyncio.Barrier(width + 1)
        rejected = asyncio.Event()
        release_survivors = asyncio.Event()
        survivors_done = asyncio.Event()
        probe_done = asyncio.Event()
        launched: asyncio.Queue[None] = asyncio.Queue()
        calls = 0
        survivors = 0

        async def attempt() -> None:
            nonlocal calls, survivors
            calls += 1
            call = calls
            if call > width:
                launched.put_nowait(None)
                await probe_done.wait()
                return
            await burst.wait()
            if call == 1:
                rejected.set()
                raise Throttled(0)
            await rejected.wait()
            if call != 2:
                await release_survivors.wait()
            survivors += 1
            if survivors == width - 1:
                survivors_done.set()

        async def independent() -> int:
            return 42

        async with asyncio.timeout(5), asyncio.TaskGroup() as group:
            for _ in range(2 * width - 1):
                group.create_task(admission.run("account", attempt))
            await burst.wait()
            assert calls == width
            await launched.get()
            release_survivors.set()
            await survivors_done.wait()
            assert await admission.run("other", independent) == 42
            with pytest.raises(TimeoutError):
                await asyncio.wait_for(launched.get(), 0.2)
            probe_done.set()
        assert calls == 2 * width

    asyncio.run(scenario())


def test_retry_budget_stops_repeated_refusals() -> None:
    """A provider asking for immediate retry cannot cause unlimited launches."""
    calls = 0

    async def refuse() -> None:
        nonlocal calls
        calls += 1
        assert calls < 10, "continued launching after repeated refusals"
        raise Throttled(0)

    with pytest.raises(Throttled):
        asyncio.run(TrialAdmission(1).run("account", refuse))
    assert calls > 1


def test_cancellation_during_backoff_has_no_detached_retry() -> None:
    """A cancelled sample leaves the slot available and owns no retry task."""

    async def scenario() -> None:
        admission = TrialAdmission(1)
        rejected = asyncio.Event()

        async def refuse() -> None:
            rejected.set()
            raise Throttled(60)

        async def measure() -> int:
            return 42

        task = asyncio.create_task(admission.run("account", refuse))
        await rejected.wait()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert await asyncio.wait_for(admission.run("other", measure), 1) == 42
        assert asyncio.all_tasks() == {asyncio.current_task()}

    asyncio.run(scenario())
