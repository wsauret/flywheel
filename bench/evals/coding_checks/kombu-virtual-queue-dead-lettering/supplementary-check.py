"""Supplementary check for kombu-virtual-queue-dead-lettering.

Run:    python3 -I supplementary-check.py [result.json]
Tree:   $KOMBU_ROOT, default /app
Exit:   0 every case passed, 1 a case failed, 2 the check could not run

"L<n>" cites a line of the task's instruction.md. Every case drives a declared
queue through Connection, Exchange, Queue, Producer and the Channel methods that
the instruction names. No case needs an internal attribute, a log message, the
unit of a stored property, or an event faster than 100 ms. Every wait is for
something that has already expired, so a slow machine cannot change a result.
"""
import itertools
import json
import os
import signal
import subprocess
import sys
import tempfile
import time

ROOT = os.path.realpath(os.environ.get('KOMBU_ROOT', '/app'))
CASE_LIMIT = 60
SHORT, PAST_SHORT = 0.3, 1.0   # a lifetime, and a wait that certainly ends it


def shift_clock(origin):
    """Give this process the monotonic clock of a host booted `origin` s ago."""
    offset = origin - time.monotonic()
    for name, scale in (('monotonic', 1), ('perf_counter', 1),
                        ('monotonic_ns', 10**9), ('perf_counter_ns', 10**9)):
        real = getattr(time, name)
        delta = offset if scale == 1 else int(offset * scale)
        setattr(time, name, lambda real=real, delta=delta: real() + delta)


if len(sys.argv) > 2 and sys.argv[1] == '--host':
    shift_clock(float(sys.argv[2]))

sys.path.insert(0, ROOT)
try:
    import kombu
    from kombu import Connection, Exchange, Producer, Queue
    assert os.path.realpath(kombu.__file__).startswith(ROOT + os.sep)
except Exception as exc:
    print('cannot load kombu from', ROOT, repr(exc))
    sys.exit(2)

serial = itertools.count()


class Broker:
    """One memory connection with names that no other case uses."""

    def __init__(self, **options):
        self.id = 'supp%d' % next(serial)
        self.connection = Connection('memory://', transport_options=options)
        self.channel = self.connection.channel()
        self.exchanges = {}

    def name(self, short):
        return f'{self.id}.{short}'

    def exchange(self, short, type='direct'):
        if short not in self.exchanges:
            exchange = Exchange(self.name(short), type=type, durable=False)
            exchange(self.channel).declare()
            self.exchanges[short] = exchange
        return self.exchanges[short]

    def queue(self, short, dlx_to=None, exchange='work', key=None, **arguments):
        """Declare a queue; `dlx_to` is the queue that receives its dead letters."""
        if dlx_to:
            self.exchange('dlx')
            arguments['x-dead-letter-exchange'] = self.name('dlx')
            arguments['x-dead-letter-routing-key'] = dlx_to
        name = self.name(short)
        Queue(name, self.exchange(exchange), routing_key=key or short,
              durable=False, queue_arguments=arguments)(self.channel).declare()
        self.exchange('dlx')
        self.channel.queue_bind(name, self.name('dlx'), short)
        return name

    def publish(self, body, key, exchange='work', **options):
        Producer(self.channel, self.exchange(exchange)).publish(
            body, routing_key=key, **options)

    def get(self, short, channel=None):
        return (channel or self.channel).basic_get(self.name(short))

    def size(self, short):
        return self.channel.queue_declare(
            self.name(short), passive=True).message_count

    def bodies(self, short):
        found = []
        while True:
            message = self.get(short)
            if message is None:
                return found
            found.append(text(message))
            message.ack()


def text(message):
    body = message.body
    return body.decode() if isinstance(body, bytes) else body


def equal(what, actual, expected):
    if actual != expected:
        raise AssertionError(f'{what}: expected {expected!r}, got {actual!r}')


def deaths(message):
    return [(d['queue'], d['reason'], d['count'])
            for d in message.headers['x-death']]


# -- L9: absolute expiry ----------------------------------------------------

def on_host(origin, action, folder, *queues):
    out = subprocess.run(
        [sys.executable, '-I', os.path.realpath(__file__), '--host',
         str(origin), action, folder, *queues],
        env={**os.environ, 'KOMBU_ROOT': ROOT}, stdout=subprocess.PIPE,
        text=True, check=True).stdout
    return json.loads(out.splitlines()[-1])


def host_main(action, folder, *queues):
    folders = {k: os.path.join(folder, k) for k in
               ('data_folder_in', 'processed_folder', 'control_folder')}
    for path in folders.values():
        os.makedirs(path, exist_ok=True)
    folders['data_folder_out'] = folders['data_folder_in']
    connection = Connection('filesystem://', transport_options={
        **folders, 'store_processed': True})
    channel = connection.channel()
    result = {}
    for spec in queues:
        name, _, ttl = spec.partition('=')
        exchange = Exchange('hosts', type='direct', durable=False)
        by_queue = ttl and name.startswith('queue-ttl')
        Queue(name, exchange, routing_key=name, durable=False, queue_arguments={
            'x-message-ttl': int(float(ttl) * 1000)} if by_queue else None,
        )(channel).declare()
        if action == 'publish':
            options = {'expiration': float(ttl)} if ttl and not by_queue else {}
            Producer(channel, exchange).publish(name, routing_key=name, **options)
        else:
            message = channel.basic_get(name, no_ack=True)
            result[name] = None if message is None else text(message)
    print(json.dumps(result))


def absolute_expiry():
    """L9 `x-expires-at` is absolute, L11 `basic_get` skips expired messages.

    A message on a shared transport outlives the publishing host, so its expiry
    must mean the same on a host that booted at another time.
    """
    with tempfile.TemporaryDirectory() as folder:
        on_host(1e3, 'publish', folder, 'message-ttl-long=900', 'queue-ttl-long=900')
        equal('unexpired messages read on another host',
              on_host(9e6, 'consume', folder, 'message-ttl-long', 'queue-ttl-long'),
              {'message-ttl-long': 'message-ttl-long',
               'queue-ttl-long': 'queue-ttl-long'})
        on_host(9e6, 'publish', folder, f'message-ttl-short={SHORT}',
                f'queue-ttl-short={SHORT}', 'no-ttl')
        time.sleep(PAST_SHORT)
        equal('expired messages read on another host',
              on_host(1e3, 'consume', folder, 'message-ttl-short',
                      'queue-ttl-short', 'no-ttl'),
              {'message-ttl-short': None, 'queue-ttl-short': None,
               'no-ttl': 'no-ttl'})


# -- L9: which TTL applies ---------------------------------------------------

def ttl_source():
    """L9 per-message `expiration` wins; L9, L21 each queue applies its own TTL."""
    b = Broker()
    remaining = lambda short: b.channel.message_ttl_remaining(
        b.get(short).serializable())
    b.queue('short-queue', **{'x-message-ttl': 60_000})
    b.publish('long message', 'short-queue', expiration=900)
    left = remaining('short-queue')
    assert 800 < left <= 900.1, f'expiration=900 on a 60 s queue left {left}'
    b.exchange('news', 'topic')
    b.queue('t60', exchange='news', key='a.*', **{'x-message-ttl': 60_000})
    b.queue('t900', exchange='news', key='#', **{'x-message-ttl': 900_000})
    b.queue('t0', exchange='news', key='*.b')
    b.publish('all', 'a.b', exchange='news')
    left = remaining('t60')
    assert 0 < left <= 60.1, f'60 s queue left {left}'
    left = remaining('t900')
    assert 800 < left <= 900.1, f'900 s queue left {left}'
    equal('queue without a TTL', remaining('t0'), None)


# -- L11, L13, L21: removal of expired messages ------------------------------

def expired_removal(remove, order, survivors):
    b = Broker()
    b.queue('src', dlx_to='dead')
    b.queue('dead')
    for body in order:
        b.publish(body, 'src',
                  **({'expiration': SHORT} if body[0] == 'x' else {}))
    time.sleep(PAST_SHORT)
    remove(b)
    found = []
    while True:
        message = b.get('dead')
        if message is None:
            break
        found.append(text(message))
        equal('x-death', deaths(message), [(b.name('src'), 'expired', 1)])
        message.ack()
    equal('dead letters', sorted(found), sorted(x for x in order if x[0] == 'x'))
    equal('survivors in order', b.bodies('src'), survivors)


def basic_get_skips_all():
    """L11 `basic_get` skips expired messages, dead-lettering each."""
    def remove(b):
        message = b.get('src')
        equal('first live message', message and text(message), 'live1')
        message.ack()
    expired_removal(remove, ['x1', 'x2', 'x3', 'live1', 'live2'], ['live2'])


def drain_scans():
    """L13 `drain_expired` removes every expired message, keeps the rest intact."""
    expired_removal(
        lambda b: equal('count', b.channel.drain_expired(b.name('src')), 2),
        ['live1', 'x1', 'live2', 'x2', 'live3'], ['live1', 'live2', 'live3'])


def expire_messages_scans():
    """L21 `expire_messages` scans the queue and returns the expired count."""
    expired_removal(
        lambda b: equal('count', b.channel.expire_messages(b.name('src')), 2),
        ['live1', 'x1', 'live2', 'x2', 'live3'], ['live1', 'live2', 'live3'])


# -- L5, L7: declaration -----------------------------------------------------

def attributes_reach_broker():
    """L5 the Queue attributes, L7 stored on declare, L19 used by reject."""
    b = Broker()
    b.exchange('dlx')
    b.queue('dead')
    Queue(b.name('src'), b.exchange('work'), routing_key='src', durable=False,
          dead_letter_exchange=b.name('dlx'),
          dead_letter_routing_key='dead')(b.channel).declare()
    b.publish('body', 'src')
    b.get('src').reject(requeue=False)
    equal('dead letters', b.bodies('dead'), ['body'])


def arguments_round_trip():
    """L7 every listed `x-*` argument is stored; L21 and is reconstructed."""
    b = Broker()
    arguments = {
        'x-dead-letter-exchange': 'some-dlx', 'x-dead-letter-routing-key': 'rk',
        'x-message-ttl': 45_000, 'x-max-length': 7, 'x-max-length-bytes': 4096,
        'x-expires': 90_000, 'x-max-priority': 5}
    b.channel.queue_declare(b.name('q'), arguments=dict(arguments))
    stored = b.channel.get_queue_properties(b.name('q'))
    equal('missing properties', [k for k in arguments
                                 if k[2:].replace('-', '_') not in stored], [])
    rebuilt = b.channel.queue_properties_for_declare(b.name('q'))
    equal('reconstructed arguments',
          {k: rebuilt.get(k) for k in arguments}, arguments)


def redeclare_replaces():
    """L3 a redeclared queue keeps none of its earlier properties."""
    b = Broker()
    b.queue('q', **{'x-max-length': 1})
    b.queue('q')
    for body in ('m0', 'm1', 'm2'):
        b.publish(body, 'q')
    equal('messages after the limit is gone', b.bodies('q'), ['m0', 'm1', 'm2'])


# -- L9: overflow ------------------------------------------------------------

def lowered_limit():
    """L3 the new limit applies, L9 `put` evicts the oldest messages."""
    b = Broker()
    b.queue('dead')
    b.queue('q', dlx_to='dead', **{'x-max-length': 5})
    for i in range(5):
        b.publish(f'm{i}', 'q')
    b.queue('q', dlx_to='dead', **{'x-max-length': 2})
    b.publish('m5', 'q')
    equal('kept', b.bodies('q'), ['m4', 'm5'])
    equal('evicted', b.bodies('dead'), ['m0', 'm1', 'm2', 'm3'])


# -- L15, L17: chains --------------------------------------------------------

def cycle_is_cut():
    """L15 a message never visits the same queue twice.

    Both hops are expiries, so the loop is fully automatic: there is no reading,
    including RabbitMQ's exemption for rejected messages, that lets it close.
    Queue sizes decide, so the lifetime of a returned message has no influence.
    """
    b = Broker()
    b.queue('a', dlx_to='b', **{'x-message-ttl': int(SHORT * 1000)})
    b.queue('b', dlx_to='a', **{'x-message-ttl': int(SHORT * 1000)})
    b.publish('body', 'a')
    time.sleep(PAST_SHORT)
    equal('live messages in a', b.bodies('a'), [])
    equal('size of b after the first hop', b.size('b'), 1)
    time.sleep(PAST_SHORT)
    equal('live messages in b', b.bodies('b'), [])
    equal('size of a after the cycle', b.size('a'), 0)


def hop_cap():
    """L15 `dead_letter_max_hops` caps the count, L17 the history of a chain."""
    b = Broker(dead_letter_max_hops=2)
    b.channel.dead_letter_max_hops = 2
    for source, target in (('a', 'b'), ('b', 'c'), ('c', 'd'), ('d', None)):
        b.queue(source, dlx_to=target)
    b.publish('body', 'a')
    b.get('a').reject(requeue=False)
    b.get('b').reject(requeue=False)
    message = b.get('c')
    assert message is not None, 'a count of 2 is within a cap of 2'
    equal('x-death', deaths(message),
          [(b.name('a'), 'rejected', 1), (b.name('b'), 'rejected', 1)])
    equal('x-first-death-queue', message.headers['x-first-death-queue'],
          b.name('a'))
    equal('redelivery_count',
          b.channel.qos.redelivery_count(message.delivery_tag), 2)
    message.reject(requeue=False)
    equal('size of d past the cap', b.size('d'), 0)


# -- L19: one publish, two queues --------------------------------------------

def two_consumers_reject():
    """L19 reject routes to the DLX of the queue the message came from.

    One topic publish (L21) reaches two queues, each read by its own consumer.
    Only the destination is asserted: the instruction does not say whether the
    two copies share a death history.
    """
    b = Broker()
    b.exchange('news', 'topic')
    b.queue('q1', dlx_to='dead1', exchange='news', key='a.*')
    b.queue('q2', dlx_to='dead2', exchange='news', key='*.b')
    b.queue('dead1')
    b.queue('dead2')
    b.publish('body', 'a.b', exchange='news')
    one = b.get('q1')
    two = b.get('q2', Connection('memory://').channel())
    one.reject(requeue=False)
    equal('dead letters of q1, q2 after q1 rejects',
          (b.size('dead1'), b.size('dead2')), (1, 0))
    two.reject(requeue=False)
    equal('dead letters of q1, q2 after q2 rejects',
          (b.size('dead1'), b.size('dead2')), (1, 1))


CASES = [absolute_expiry, ttl_source, basic_get_skips_all, drain_scans,
         expire_messages_scans, attributes_reach_broker, arguments_round_trip,
         redeclare_replaces, lowered_limit, cycle_is_cut, hop_cap,
         two_consumers_reject]


def on_alarm(*_):
    raise TimeoutError(f'case exceeded {CASE_LIMIT} s')


def main():
    signal.signal(signal.SIGALRM, on_alarm)
    results = {}
    for case in CASES:
        signal.alarm(CASE_LIMIT)
        try:
            case()
            results[case.__name__] = 'pass'
        except Exception as exc:
            results[case.__name__] = f'{type(exc).__name__}: {exc}'[:300]
        finally:
            signal.alarm(0)
        print(case.__name__, results[case.__name__], flush=True)
    failed = [k for k, v in results.items() if v != 'pass']
    report = {'pass': not failed, 'failed': failed, 'cases': results}
    if len(sys.argv) > 1:
        with open(sys.argv[1], 'w') as f:
            json.dump(report, f, indent=1)
    print('SUPPLEMENTARY', 'pass' if not failed else 'fail', failed)
    return bool(failed)


if __name__ == '__main__':
    if len(sys.argv) > 2 and sys.argv[1] == '--host':
        host_main(*sys.argv[3:])
    else:
        sys.exit(main())
