"""Share provider feedback across Inspect samples without parking an active trial slot."""

import asyncio
import random
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import TypeVar

from paired_evals import EvalsError, Throttled

_T = TypeVar("_T")
_MAX_RETRIES = 5
_MAX_HOLD_S = 300


@dataclass
class _Account:
    limit: int
    generation_active: int = 0
    generation: int = 0
    successes: int = 0
    hold_until: float = 0
    blocked: str | None = None


class TrialAdmission:
    """Admit actual launches, not waiting samples, up to a run's concurrency limit."""

    def __init__(self, concurrency: int) -> None:
        """Start each account at full concurrency. A new run or resume takes a fresh reading."""
        self._limit = concurrency
        self._active = 0
        self._accounts: dict[str, _Account] = {}
        self._changed = asyncio.Event()

    async def _admit(self, account: _Account) -> None:
        while True:
            if account.blocked:
                raise EvalsError(account.blocked)
            if self._active == self._limit or account.generation_active == account.limit:
                await self._changed.wait()
                continue
            delay = account.hold_until - time.monotonic()
            if delay <= 0:
                break
            # A later response can extend the hold or close admission before this timer expires.
            try:
                async with asyncio.timeout(delay):
                    await self._changed.wait()
            except TimeoutError:
                pass
        self._active += 1
        account.generation_active += 1

    async def run(self, key: str, measure: Callable[[], Awaitable[_T]]) -> _T:
        """Run a fresh attempt on each temporary refusal. Return a measurement or propagate the failure.

        Exhausted quota and long holds block the account until resume. Never cancel work already admitted.
        """
        account = self._accounts.setdefault(key, _Account(self._limit))
        retries = 0
        while True:
            await self._admit(account)
            generation = account.generation
            try:
                result = await measure()
            except Throttled as error:
                delay = error.retry_after_s
                if error.quota or (delay is not None and delay > _MAX_HOLD_S):
                    account.blocked = f"{error}; resume when capacity is available"
                    raise
                # Start with one probe. Older attempts still occupy run slots but do not prove recovery.
                account.generation += 1
                account.generation_active = 0
                account.limit = 1
                account.successes = 0
                delay = delay if delay is not None else 2**retries
                account.hold_until = max(account.hold_until, time.monotonic() + delay + random.uniform(0.01, 0.05))
                if retries == _MAX_RETRIES:
                    raise
                retries += 1
            else:
                # A clean window earns one extra slot. Late completions from a rejected wave do not count.
                if account.generation == generation and account.limit < self._limit:
                    account.successes += 1
                    if account.successes >= account.limit:
                        account.limit += 1
                        account.successes = 0
                return result
            finally:
                self._active -= 1
                if account.generation == generation:
                    account.generation_active -= 1
                self._changed.set()
                self._changed = asyncio.Event()
