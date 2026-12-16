# @purpose: Pin the Modbus client's failure classification and CommStats bookkeeping — the
# layer every offline/link banner and the #76 comm report is built on. A PumpClient with its
# pymodbus transport swapped for an in-memory fake: no socket is opened, so each test asks
# one question (which category? which counter? was the socket flushed?) and nothing else.
from __future__ import annotations

import socket
import struct

import pytest
from pymodbus import ModbusException

import bridge.modbus_client as mc
from bridge import registers as R
from bridge.modbus_client import CommStats, ModbusError, PumpClient


class _FakeSocket:
    def __init__(self, raise_on_setsockopt: bool = False):
        self.raise_on_setsockopt = raise_on_setsockopt
        self.setsockopt_calls: list[tuple] = []

    def setsockopt(self, level, optname, value):
        self.setsockopt_calls.append((level, optname, value))
        if self.raise_on_setsockopt:
            raise OSError("Bad file descriptor")


class _FakeTransport:
    def __init__(self, sock):
        self._sock = sock

    def get_extra_info(self, name, default=None):
        return self._sock if name == "socket" else default


class _FakeCtx:
    def __init__(self, sock):
        self.transport = _FakeTransport(sock)


class _FakeResp:
    def __init__(self, registers=None, error: bool = False):
        if registers is not None:
            self.registers = registers
        self._error = error

    def isError(self):
        return self._error

    def __str__(self):
        return "ExceptionResponse(illegal data address)"


class _FakeModbus:
    """Stand-in for AsyncModbusTcpClient: scripted connect results, one scripted read/write
    outcome (a response object or an exception to raise), and a record of every close()."""

    def __init__(self, sock=None, connect_results=None):
        self.connected = False
        self.connect_results = list(connect_results or [True])
        self.read_outcome = None
        self.write_outcome = None
        self.read_calls: list[tuple] = []
        self.write_calls: list[tuple] = []
        self.close_calls = 0
        self.ctx = _FakeCtx(sock)

    async def connect(self):
        ok = self.connect_results.pop(0) if len(self.connect_results) > 1 else self.connect_results[0]
        self.connected = ok
        return ok

    async def read_holding_registers(self, address, count=1, device_id=1):
        self.read_calls.append((address, count, device_id))
        return self._deliver(self.read_outcome)

    async def write_register(self, address, value, device_id=1):
        self.write_calls.append((address, value, device_id))
        return self._deliver(self.write_outcome)

    @staticmethod
    def _deliver(outcome):
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome

    def close(self):
        self.close_calls += 1
        self.connected = False


@pytest.fixture
async def rig(monkeypatch):
    """A PumpClient whose transport is the fake above. Returns (client, fake, socket). Async
    (like the rest of the suite) so the pymodbus object PumpClient builds in __init__ sees a
    running loop; it is swapped out before anything could touch the network."""
    sock = _FakeSocket()
    fake = _FakeModbus(sock)
    client = PumpClient("127.0.0.1", 1, 1)
    monkeypatch.setattr(client, "_client", fake)
    return client, fake, sock


# --- _classify ------------------------------------------------------------------------------

@pytest.mark.parametrize("message", [
    "Modbus Error: [Connection] timeout",
    "TIMEOUT waiting for reply",
    "request Timed Out after 5s",
    "No Response received from the remote slave",
    "no response",
])
async def test_classify_timeout_phrases_any_case(rig, message):
    client, _, _ = rig
    assert client._classify(ModbusException(message)) == "timeout"
    assert client.stats.timeouts == 1
    assert client.stats.io_errors == 0
    assert client.stats.last_error_category == "timeout"


@pytest.mark.parametrize("message", [
    "CRC check failed",
    "Connection reset by peer",
    "unpack requires a buffer of 2 bytes",
    "",
])
async def test_classify_everything_else_is_io(rig, message):
    client, _, _ = rig
    assert client._classify(ModbusException(message)) == "io"
    assert client.stats.io_errors == 1
    assert client.stats.timeouts == 0
    assert client.stats.last_error_category == "io"


async def test_classify_overwrites_last_error_category_each_call(rig):
    client, _, _ = rig
    client._classify(ModbusException("timeout"))
    assert client.stats.last_error_category == "timeout"
    client._classify(ModbusException("CRC check failed"))
    assert client.stats.last_error_category == "io"
    client._classify(ModbusException("no response"))
    assert client.stats.last_error_category == "timeout"
    assert (client.stats.timeouts, client.stats.io_errors) == (2, 1)


# --- read_block: ModbusException path -------------------------------------------------------

async def test_read_timeout_exception_sets_category_and_flushes_socket(rig):
    client, fake, sock = rig
    fake.read_outcome = ModbusException("Modbus Error: [Input/Output] No response received")
    with pytest.raises(ModbusError) as exc:
        await client.read_block(R.BLOCK_STATUS)
    assert exc.value.category == "timeout"
    assert str(exc.value).startswith(f"timeout reading {R.BLOCK_STATUS.start}")
    assert isinstance(exc.value.__cause__, ModbusException)
    assert client.stats.timeouts == 1
    assert client.stats.last_error_category == "timeout"
    assert fake.close_calls == 1                      # the TCP session was dropped...
    assert sock.setsockopt_calls and sock.setsockopt_calls[0][1] == socket.SO_LINGER  # ...with RST


async def test_read_io_exception_sets_category_and_flushes_socket(rig):
    client, fake, _ = rig
    fake.read_outcome = ModbusException("CRC check failed")
    with pytest.raises(ModbusError) as exc:
        await client.read_block(R.BLOCK_STATUS)
    assert exc.value.category == "io"
    assert str(exc.value).startswith(f"io reading {R.BLOCK_STATUS.start}")
    assert client.stats.io_errors == 1
    assert client.stats.timeouts == 0
    assert client.stats.last_error_category == "io"
    assert fake.close_calls == 1


async def test_write_exception_is_classified_and_flushed_too(rig):
    client, fake, _ = rig
    fake.write_outcome = ModbusException("timed out")
    with pytest.raises(ModbusError) as exc:
        await client.write_register_verified(R.REG_SETPOINT_HEATING, 45)
    assert exc.value.category == "timeout"
    assert "writing" in str(exc.value)
    assert client.stats.timeouts == 1
    assert fake.close_calls == 1
    assert fake.read_calls == []                      # no read-back after a failed write


# --- read_block: exception response (pump answered with a Modbus exception PDU) -------------

async def test_exception_response_counts_and_keeps_socket_open(rig):
    client, fake, sock = rig
    fake.read_outcome = _FakeResp(error=True)
    with pytest.raises(ModbusError) as exc:
        await client.read_block(R.BLOCK_CONTROL)
    assert exc.value.category == "exception"
    assert f"exception response for {R.BLOCK_CONTROL.start}" in str(exc.value)
    assert client.stats.exception_responses == 1
    assert client.stats.last_error_category == "exception"
    assert (client.stats.timeouts, client.stats.io_errors) == (0, 0)
    assert fake.close_calls == 0                      # the gateway+pump link is fine: keep it
    assert sock.setsockopt_calls == []


async def test_exception_response_on_write_counts_and_keeps_socket_open(rig):
    client, fake, _ = rig
    fake.write_outcome = _FakeResp(error=True)
    with pytest.raises(ModbusError) as exc:
        await client.write_register_verified(R.REG_SETPOINT_HEATING, 45)
    assert exc.value.category == "exception"
    assert client.stats.exception_responses == 1
    assert fake.close_calls == 0


# --- read_block: shape guard ----------------------------------------------------------------

async def test_short_response_is_io_and_message_names_both_counts(rig):
    client, fake, _ = rig
    fake.read_outcome = _FakeResp(registers=[0] * R.BLOCK_TELEMETRY.count)  # 51 for a 40-request
    with pytest.raises(ModbusError) as exc:
        await client.read_block(R.BLOCK_CONTROL)
    assert exc.value.category == "io"
    assert client.stats.last_error_category == "io"
    assert client.stats.io_errors == 1
    assert client.stats.timeouts == 0
    assert client.stats.exception_responses == 0
    assert fake.close_calls == 1
    msg = str(exc.value)
    assert f"got {R.BLOCK_TELEMETRY.count} registers" in msg
    assert f"expected {R.BLOCK_CONTROL.count}" in msg


async def test_response_without_registers_attribute_is_io(rig):
    client, fake, sock = rig
    fake.read_outcome = _FakeResp()                   # isError() False, but no .registers at all
    with pytest.raises(ModbusError) as exc:
        await client.read_block(R.BLOCK_STATUS)
    assert exc.value.category == "io"
    assert client.stats.io_errors == 1
    assert client.stats.last_error_category == "io"
    assert fake.close_calls == 1
    assert sock.setsockopt_calls[0][1] == socket.SO_LINGER
    msg = str(exc.value)
    assert "got no registers" in msg
    assert f"expected {R.BLOCK_STATUS.count}" in msg


async def test_correct_count_returns_block_dict_keyed_from_start(rig):
    client, fake, _ = rig
    values = list(range(100, 100 + R.BLOCK_STATUS.count))
    fake.read_outcome = _FakeResp(registers=values)
    out = await client.read_block(R.BLOCK_STATUS)
    assert out == {R.BLOCK_STATUS.start + i: v for i, v in enumerate(values)}
    assert list(out)[0] == R.BLOCK_STATUS.start
    assert fake.read_calls == [(R.BLOCK_STATUS.start, R.BLOCK_STATUS.count, 1)]
    assert fake.close_calls == 0
    assert client.stats.as_dict()["last_error_category"] == ""
    assert (client.stats.timeouts, client.stats.io_errors, client.stats.exception_responses) == (0, 0, 0)


async def test_read_register_unwraps_single_address(rig):
    client, fake, _ = rig
    fake.read_outcome = _FakeResp(registers=[47])
    assert await client.read_register(R.REG_SETPOINT_HEATING) == 47
    assert fake.read_calls == [(R.REG_SETPOINT_HEATING, 1, 1)]


# --- record_poll / CommStats.as_dict --------------------------------------------------------

async def test_record_poll_ok_resets_consecutive_failures_and_stamps_last_ok(rig, monkeypatch):
    client, _, _ = rig
    monkeypatch.setattr(mc.time, "time", lambda: 1_700_000_000.5)
    client.stats.consecutive_failures = 7
    assert client.stats.last_ok_ts is None
    client.record_poll(ok=True)
    assert client.stats.ok_polls == 1
    assert client.stats.error_polls == 0
    assert client.stats.consecutive_failures == 0
    assert client.stats.last_ok_ts == 1_700_000_000.5


async def test_record_poll_failure_increments_error_polls_and_streak(rig):
    client, _, _ = rig
    client.record_poll(ok=False)
    client.record_poll(ok=False)
    assert client.stats.error_polls == 2
    assert client.stats.consecutive_failures == 2
    assert client.stats.ok_polls == 0
    assert client.stats.last_ok_ts is None            # a failure never stamps the ok clock
    client.record_poll(ok=True)
    assert client.stats.consecutive_failures == 0
    assert client.stats.error_polls == 2              # the streak resets, the total does not


def test_as_dict_error_rate_is_zero_with_no_polls():
    stats = CommStats()
    d = stats.as_dict()
    assert d["error_rate"] == 0.0
    assert d["last_ok_ts"] is None
    assert d["last_error_category"] == ""
    assert set(d) == {
        "ok_polls", "error_polls", "timeouts", "io_errors", "exception_responses",
        "connect_failures", "reconnects", "consecutive_failures", "last_ok_ts",
        "last_error_category", "error_rate", "crc_errors", "mismatched_frames",
        "slow_requests", "last_rtt_ms", "max_rtt_ms",
    }


def test_as_dict_error_rate_is_rounded_to_four_places():
    stats = CommStats(ok_polls=2, error_polls=1)       # 1/3 = 0.3333...
    assert stats.as_dict()["error_rate"] == 0.3333
    stats = CommStats(ok_polls=0, error_polls=5)
    assert stats.as_dict()["error_rate"] == 1.0
    stats = CommStats(ok_polls=6, error_polls=1)       # 1/7 = 0.142857...
    assert stats.as_dict()["error_rate"] == 0.1429


def test_as_dict_mirrors_every_counter():
    stats = CommStats(ok_polls=10, error_polls=2, timeouts=1, io_errors=1,
                      exception_responses=3, connect_failures=4, reconnects=5,
                      consecutive_failures=2, last_ok_ts=123.0, last_error_category="timeout")
    d = stats.as_dict()
    for key in ("ok_polls", "error_polls", "timeouts", "io_errors", "exception_responses",
                "connect_failures", "reconnects", "consecutive_failures", "last_ok_ts",
                "last_error_category"):
        assert d[key] == getattr(stats, key), key


# --- _ensure_connected ----------------------------------------------------------------------

async def test_first_connect_is_not_a_reconnect(rig):
    client, fake, _ = rig
    await client._ensure_connected()
    assert fake.connected is True
    assert client.stats.reconnects == 0
    assert client.stats.connect_failures == 0
    await client._ensure_connected()                  # already connected: no connect() call
    assert client.stats.reconnects == 0


async def test_reconnect_counts_only_after_a_prior_successful_connect(rig):
    client, fake, _ = rig
    await client._ensure_connected()
    fake.connected = False                            # the link dropped
    await client._ensure_connected()
    assert client.stats.reconnects == 1
    fake.connected = False
    await client._ensure_connected()
    assert client.stats.reconnects == 2


async def test_connect_failure_before_any_success_never_counts_as_reconnect(rig):
    client, fake, _ = rig
    fake.connect_results = [False, False, True]
    for _ in range(2):
        with pytest.raises(ModbusError) as exc:
            await client._ensure_connected()
        assert exc.value.category == "connect"
        assert client.stats.last_error_category == "connect"
    assert client.stats.connect_failures == 2
    assert client.stats.reconnects == 0
    await client._ensure_connected()                  # first success: still not a reconnect
    assert client.stats.reconnects == 0
    assert client._consecutive_connect_failures == 0


async def test_connect_failure_after_success_then_recovery_is_one_reconnect(rig):
    client, fake, _ = rig
    fake.connect_results = [True, False, True]
    await client._ensure_connected()
    fake.connected = False
    with pytest.raises(ModbusError):
        await client._ensure_connected()
    assert client.stats.connect_failures == 1
    assert client.stats.reconnects == 0               # a failed attempt is not a reconnect
    await client._ensure_connected()
    assert client.stats.reconnects == 1


# --- _hard_close ----------------------------------------------------------------------------

async def test_hard_close_sets_linger_zero_then_closes(rig):
    client, fake, sock = rig
    client._hard_close()
    assert len(sock.setsockopt_calls) == 1
    level, optname, value = sock.setsockopt_calls[0]
    assert (level, optname) == (socket.SOL_SOCKET, socket.SO_LINGER)
    assert value == struct.pack("ii", 1, 0)           # l_onoff=1, l_linger=0 → RST on close
    assert fake.close_calls == 1


async def test_hard_close_tolerates_dead_socket(monkeypatch):
    sock = _FakeSocket(raise_on_setsockopt=True)
    fake = _FakeModbus(sock)
    client = PumpClient("127.0.0.1", 1, 1)
    monkeypatch.setattr(client, "_client", fake)
    client._hard_close()                              # must not raise
    assert sock.setsockopt_calls                      # it tried...
    assert fake.close_calls == 1                      # ...and still closed the transport


async def test_hard_close_without_transport_still_closes(monkeypatch):
    fake = _FakeModbus(sock=None)
    fake.ctx = None                                   # never connected: pymodbus has no ctx.transport
    client = PumpClient("127.0.0.1", 1, 1)
    monkeypatch.setattr(client, "_client", fake)
    client._hard_close()
    assert fake.close_calls == 1


async def test_flush_socket_only_for_timeout_and_io(rig):
    client, fake, _ = rig
    client._flush_socket("exception")
    client._flush_socket("connect")
    assert fake.close_calls == 0
    client._flush_socket("timeout")
    assert fake.close_calls == 1
    client._flush_socket("io")
    assert fake.close_calls == 2
