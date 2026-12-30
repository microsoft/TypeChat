"""
Tests for process_requests reading input files.

Input files are read as UTF-8 regardless of the platform's default text encoding.
Bare open() would instead use locale.getpreferredencoding(False), which is a non-UTF-8
codec on many Windows installs (commonly cp1252) and cannot decode non-ASCII input.

The platform default is simulated here rather than taken from the host locale, so these
tests exercise the same code path on every platform and Python version.
"""

import asyncio
import builtins
from pathlib import Path
from typing import Any

import pytest
from typechat._internal.interactive import process_requests

# A line no non-UTF-8 single-byte codec can round-trip.
NON_ASCII_LINE = "\u30b3\u30fc\u30d2\u30fc\u3092\u4e00\u3064\u304f\u3060\u3055\u3044"


@pytest.fixture
def default_encoding_is_cp1252(monkeypatch: pytest.MonkeyPatch):
    """Make encoding-less open() calls behave as they do under a cp1252 locale."""
    real_open = builtins.open

    def fake_open(file: Any, mode: str = "r", *args: Any, **kwargs: Any) -> Any:
        if "b" not in mode and kwargs.get("encoding") is None:
            kwargs["encoding"] = "cp1252"
        return real_open(file, mode, *args, **kwargs)

    monkeypatch.setattr(builtins, "open", fake_open)


def _write_utf8(tmp_path: Path, text: str) -> str:
    path = tmp_path / "input.txt"
    path.write_text(text + "\n", encoding="utf-8")
    return str(path)


def _collect(input_file_name: str) -> list[str]:
    seen: list[str] = []

    async def handler(request: str) -> None:
        seen.append(request)

    asyncio.run(process_requests("> ", input_file_name, handler))
    return seen


@pytest.mark.usefixtures("default_encoding_is_cp1252")
def test_reads_non_ascii_input_file_under_non_utf8_default_encoding(tmp_path: Path):
    input_file_name = _write_utf8(tmp_path, NON_ASCII_LINE)

    requests = _collect(input_file_name)

    assert [line.rstrip("\n") for line in requests] == [NON_ASCII_LINE]


@pytest.mark.usefixtures("default_encoding_is_cp1252")
def test_reads_ascii_input_file_under_non_utf8_default_encoding(tmp_path: Path):
    input_file_name = _write_utf8(tmp_path, "one cappuccino please")

    requests = _collect(input_file_name)

    assert [line.rstrip("\n") for line in requests] == ["one cappuccino please"]


@pytest.mark.usefixtures("default_encoding_is_cp1252")
def test_reads_cp1252_representable_input_file_without_corrupting_it(tmp_path: Path):
    # The UTF-8 bytes of "café" decode under cp1252 as "cafÃ©" rather than raising, so a
    # non-UTF-8 read corrupts this line silently instead of failing.
    input_file_name = _write_utf8(tmp_path, "one café please")

    requests = _collect(input_file_name)

    assert [line.rstrip("\n") for line in requests] == ["one café please"]


def test_skips_bare_comment_marker_and_passes_lines_without_line_endings(tmp_path: Path):
    # Matches the TypeScript processRequests: a bare "#" is a comment line, and each
    # request is the line's text without its line ending.
    path = tmp_path / "input.txt"
    path.write_text("#\n# Conversations\n\none latte please\n#latte is a request\n", encoding="utf-8")

    requests = _collect(str(path))

    assert requests == ["one latte please", "#latte is a request"]


def test_prints_each_request_once_without_a_blank_line(tmp_path: Path, capsys: pytest.CaptureFixture[str]):
    path = tmp_path / "input.txt"
    path.write_text("one latte please\ntwo mochas\n", encoding="utf-8")

    _collect(str(path))

    assert capsys.readouterr().out == "> one latte please\n> two mochas\n"


def test_interactive_input_skips_empty_lines(monkeypatch: pytest.MonkeyPatch):
    # Pressing Enter on an empty prompt shouldn't send an empty request, as in TypeScript.
    answers = iter(["", "   ", "one latte please", "quit"])

    def fake_input(_prompt: str) -> str:
        return next(answers)

    monkeypatch.setattr(builtins, "input", fake_input)
    seen: list[str] = []

    async def handler(request: str) -> None:
        seen.append(request)

    asyncio.run(process_requests("> ", None, handler))

    assert seen == ["one latte please"]


def _write_bytes(tmp_path: Path, data: bytes) -> str:
    path = tmp_path / "input.txt"
    path.write_bytes(data)
    return str(path)


def test_skips_a_comment_after_a_byte_order_mark(tmp_path: Path):
    # Notepad and PowerShell 5 can save UTF-8 files with a byte order mark.
    input_file_name = _write_bytes(tmp_path, b"\xef\xbb\xbf# a comment\nfirst request\n")

    assert _collect(input_file_name) == ["first request"]


def test_drops_a_byte_order_mark_before_the_first_request(tmp_path: Path):
    input_file_name = _write_bytes(tmp_path, b"\xef\xbb\xbffirst request\nsecond request\n")

    assert _collect(input_file_name) == ["first request", "second request"]


def test_skips_a_first_line_that_is_only_a_byte_order_mark(tmp_path: Path):
    input_file_name = _write_bytes(tmp_path, b"\xef\xbb\xbf\nfirst request\n")

    assert _collect(input_file_name) == ["first request"]


def test_keeps_a_byte_order_mark_after_the_start_of_the_file(tmp_path: Path):
    input_file_name = _write_bytes(tmp_path, "first request\n\ufeffsecond request\n".encode("utf-8"))

    assert _collect(input_file_name) == ["first request", "\ufeffsecond request"]


@pytest.mark.parametrize("data", [b"\xef", b"\xef\xbb"], ids=["one-byte", "two-bytes"])
def test_reports_a_file_cut_off_inside_a_byte_order_mark(tmp_path: Path, data: bytes):
    # Neither input is a complete byte order mark, so a damaged file must not look like an empty run.
    input_file_name = _write_bytes(tmp_path, data)

    with pytest.raises(UnicodeDecodeError):
        _collect(input_file_name)
