"""Tests for the KDE Plasma Wayland portal backend (no live portal needed)."""

from __future__ import annotations

import asyncio
import io
import os
from pathlib import Path
from types import SimpleNamespace

import pytest
from PIL import Image

from openskydive.actions import Action
from openskydive.backends import factory, wayland


class FakePortal:
    """In-memory stand-in for PortalInput running inside the driver's loop."""

    def __init__(self) -> None:
        self.calls: list[tuple] = []
        self.connected = 0
        self.stream_id = 7

    async def open_pipe_wire_remote(self) -> int:
        self.calls.append(("open_pipe_wire_remote",))
        return os.open("/dev/null", os.O_RDONLY)

    async def connect(self) -> None:
        self.connected += 1

    async def disconnect(self) -> None:
        self.calls.append(("disconnect",))

    async def move(self, x: float, y: float) -> None:
        self.calls.append(("move", round(float(x), 3), round(float(y), 3)))

    async def button(self, code: int, pressed: bool) -> None:
        self.calls.append(("button", code, pressed))

    async def keysym(self, sym: int, pressed: bool) -> None:
        self.calls.append(("keysym", sym, pressed))

    async def axis(self, dy: float) -> None:
        self.calls.append(("axis", float(dy)))


class FakeDriver:
    """Records WaylandRuntime input calls without touching a portal."""

    def __init__(self) -> None:
        self.calls: list[tuple] = []

    def move(self, x: int, y: int) -> None:
        self.calls.append(("move", x, y))

    def click(self, x: int, y: int, *, button: str = "left", count: int = 1) -> None:
        self.calls.append(("click", x, y, button, count))

    def drag(self, x: int, y: int, to_x: int, to_y: int) -> None:
        self.calls.append(("drag", x, y, to_x, to_y))

    def scroll(self, amount: int) -> None:
        self.calls.append(("scroll", amount))

    def type_text(self, text: str) -> None:
        self.calls.append(("type", text))

    def key(self, combo: str) -> None:
        self.calls.append(("key", combo))


def make_driver(portal: FakePortal) -> wayland.WaylandDriver:
    return wayland.WaylandDriver(portal_factory=lambda: portal)


def test_session_detection():
    assert wayland.is_wayland_session({"WAYLAND_DISPLAY": "wayland-0", "XDG_SESSION_TYPE": "wayland"})
    assert not wayland.is_wayland_session({"DISPLAY": ":0", "XDG_SESSION_TYPE": "x11"})
    assert not wayland.is_wayland_session({"WAYLAND_DISPLAY": "wayland-0", "XDG_SESSION_TYPE": "x11"})
    assert wayland.is_kde_wayland({"WAYLAND_DISPLAY": "wayland-0", "XDG_CURRENT_DESKTOP": "KDE"})
    assert wayland.is_kde_wayland({"WAYLAND_DISPLAY": "wayland-0", "KDE_FULL_SESSION": "true"})
    assert not wayland.is_kde_wayland({"WAYLAND_DISPLAY": "wayland-0", "XDG_CURRENT_DESKTOP": "GNOME"})
    assert not wayland.is_kde_wayland({"DISPLAY": ":0", "XDG_CURRENT_DESKTOP": "KDE"})


def test_char_keysym_unicode_rule():
    assert wayland.char_keysym("a") == 0x61
    assert wayland.char_keysym(" ") == 0x20
    assert wayland.char_keysym("é") == 0x010000E9
    assert wayland.char_keysym("ж") == 0x01000436
    assert wayland.char_keysym("中") == 0x01004E2D


def test_parse_chord():
    assert wayland.parse_chord("ctrl+shift+t") == [wayland.KEYSYM["ctrl"], wayland.KEYSYM["shift"], 0x74]
    assert wayland.parse_chord("primary+a") == [wayland.KEYSYM["ctrl"], 0x61]
    assert wayland.parse_chord("super+left") == [wayland.KEYSYM["super"], wayland.KEYSYM["left"]]
    assert wayland.parse_chord("enter") == [wayland.KEYSYM["enter"]]
    with pytest.raises(ValueError):
        wayland.parse_chord("ctrl+notakey")
    with pytest.raises(ValueError):
        wayland.parse_chord("")


def test_driver_click_sequence():
    fake = FakePortal()
    driver = make_driver(fake)
    try:
        driver.click(10, 20)
    finally:
        driver.close()
    assert fake.connected == 1
    assert fake.calls[0] == ("move", 10.0, 20.0)
    assert ("button", wayland.BTN["left"], True) in fake.calls
    assert ("button", wayland.BTN["left"], False) in fake.calls
    assert fake.calls.count(("button", wayland.BTN["left"], True)) == 1
    assert fake.calls[-1] == ("disconnect",)


def test_driver_double_and_right_click():
    fake = FakePortal()
    driver = make_driver(fake)
    try:
        driver.click(3, 4, button="right")
        driver.click(5, 6, count=2)
    finally:
        driver.close()
    assert fake.calls.count(("button", wayland.BTN["right"], True)) == 1
    assert fake.calls.count(("button", wayland.BTN["left"], True)) == 2
    assert fake.calls.count(("button", wayland.BTN["left"], False)) == 2


def test_driver_drag_releases_button():
    fake = FakePortal()
    driver = make_driver(fake)
    try:
        driver.drag(0, 0, 80, 40)
    finally:
        driver.close()
    downs = fake.calls.count(("button", wayland.BTN["left"], True))
    ups = fake.calls.count(("button", wayland.BTN["left"], False))
    assert downs == ups == 1
    assert fake.calls[-2] == ("button", wayland.BTN["left"], False)
    moves = [c for c in fake.calls if c[0] == "move"]
    assert moves[0] == ("move", 0.0, 0.0)
    assert moves[-1] == ("move", 80.0, 40.0)


def test_driver_scroll_units():
    fake = FakePortal()
    driver = make_driver(fake)
    try:
        driver.scroll(0)
        driver.scroll(3)
        driver.scroll(-1)
    finally:
        driver.close()
    axes = [c for c in fake.calls if c[0] == "axis"]
    assert axes == [("axis", 360.0), ("axis", -120.0)]


def test_driver_type_text_uses_keysyms():
    fake = FakePortal()
    driver = make_driver(fake)
    try:
        driver.type_text("Aé\n")
    finally:
        driver.close()
    keys = [(c[1], c[2]) for c in fake.calls if c[0] == "keysym"]
    assert keys == [
        (0x41, True),
        (0x41, False),
        (0x010000E9, True),
        (0x010000E9, False),
        (wayland.KEYSYM["enter"], True),
        (wayland.KEYSYM["enter"], False),
    ]


def test_driver_key_chord_press_and_release_order():
    fake = FakePortal()
    driver = make_driver(fake)
    try:
        driver.key("ctrl+shift+t")
    finally:
        driver.close()
    keys = [(c[1], c[2]) for c in fake.calls if c[0] == "keysym"]
    ctrl, shift, t = wayland.KEYSYM["ctrl"], wayland.KEYSYM["shift"], 0x74
    assert keys == [
        (ctrl, True),
        (shift, True),
        (t, True),
        (t, False),
        (shift, False),
        (ctrl, False),
    ]


def test_driver_reports_missing_dependency():
    if wayland.portal_dependency_available():
        pytest.skip("dbus-fast is installed")
    driver = wayland.WaylandDriver()
    try:
        with pytest.raises(wayland.PortalError):
            driver.move(1, 2)
    finally:
        driver.close()


def test_screenshot_uses_spectacle_and_reads_png(monkeypatch):
    calls: list[list[str]] = []

    def fake_run(cmd, **kwargs):
        calls.append(cmd)
        out = Path(cmd[cmd.index("-o") + 1])
        Image.new("RGB", (4, 3), "white").save(out)
        return SimpleNamespace(returncode=0)

    monkeypatch.setattr(wayland.shutil, "which", lambda name: "/usr/bin/spectacle" if name == "spectacle" else None)
    monkeypatch.setattr(wayland.subprocess, "run", fake_run)
    driver = wayland.WaylandDriver()
    try:
        image = driver._spectacle_screenshot()
    finally:
        driver.close()
    assert image.size == (4, 3)
    assert calls and calls[0][:5] == ["/usr/bin/spectacle", "-f", "-b", "-n", "-p"]
    assert calls[0][-2:] == ["-o", calls[0][-1]]
    assert not Path(calls[0][-1]).exists()


def test_screenshot_retries_and_errors(monkeypatch):
    calls = []

    def fake_run(cmd, **kwargs):
        calls.append(cmd)
        return SimpleNamespace(returncode=0)  # writes nothing, like a busy Spectacle

    monkeypatch.setattr(wayland.shutil, "which", lambda name: "/usr/bin/spectacle")
    monkeypatch.setattr(wayland.subprocess, "run", fake_run)
    monkeypatch.setattr(wayland.time, "sleep", lambda _: None)
    driver = wayland.WaylandDriver(screenshot_tries=2)
    try:
        with pytest.raises(RuntimeError, match="no screenshot"):
            driver._spectacle_screenshot()
    finally:
        driver.close()
    assert len(calls) == 2


def test_screenshot_requires_spectacle(monkeypatch):
    monkeypatch.setattr(wayland.shutil, "which", lambda name: None)
    driver = wayland.WaylandDriver()
    try:
        with pytest.raises(RuntimeError, match="spectacle is required"):
            driver._spectacle_screenshot()
    finally:
        driver.close()


def make_runtime(driver: FakeDriver) -> wayland.WaylandRuntime:
    rt = object.__new__(wayland.WaylandRuntime)
    rt._wayland_driver = driver
    return rt


def test_runtime_execute_actions_use_driver():
    driver = FakeDriver()
    rt = make_runtime(driver)
    assert rt._execute_linux(Action("click", x=11, y=22), speed=0).ok
    assert rt._execute_linux(Action("double_click", x=1, y=2), speed=0).ok
    assert rt._execute_linux(Action("right_click", x=3, y=4), speed=0).ok
    assert rt._execute_linux(Action("move", x=5, y=6), speed=0).ok
    assert rt._execute_linux(Action("drag", x=0, y=0, to_x=7, to_y=8), speed=0).ok
    assert rt._execute_linux(Action("scroll", x=9, y=10, amount=2), speed=0).ok
    assert rt._execute_linux(Action("type", text="hi"), speed=0).ok
    assert rt._execute_linux(Action("key", keys="ctrl+a"), speed=0).ok
    assert driver.calls == [
        ("click", 11, 22, "left", 1),
        ("click", 1, 2, "left", 2),
        ("click", 3, 4, "right", 1),
        ("move", 5, 6),
        ("drag", 0, 0, 7, 8),
        ("move", 9, 10),
        ("scroll", 2),
        ("type", "hi"),
        ("key", "ctrl+a"),
    ]


def test_runtime_rejects_missing_coordinates_and_unsupported_actions():
    rt = make_runtime(FakeDriver())
    assert not rt._execute_linux(Action("click"), speed=0).ok
    assert not rt._execute_linux(Action("drag", x=1, y=2), speed=0).ok
    assert not rt._execute_linux(Action("done"), speed=0).ok


def test_capabilities_report_kde_wayland(monkeypatch):
    monkeypatch.setenv("WAYLAND_DISPLAY", "wayland-0")
    monkeypatch.setenv("XDG_SESSION_TYPE", "wayland")
    monkeypatch.setenv("XDG_CURRENT_DESKTOP", "KDE")
    monkeypatch.setattr(factory.shutil, "which", lambda name: "/usr/bin/spectacle" if name == "spectacle" else None)
    monkeypatch.setattr(wayland, "portal_dependency_available", lambda: True)
    caps = factory.runtime_capabilities("real")["real_desktop"]
    assert caps["available"] is True
    assert "spectacle" in caps["capture"]
    assert "RemoteDesktop" in caps["input"]
    assert any("consent dialog" in note for note in caps["notes"])


def test_capabilities_report_missing_wayland_dependency(monkeypatch):
    monkeypatch.setenv("WAYLAND_DISPLAY", "wayland-0")
    monkeypatch.setenv("XDG_SESSION_TYPE", "wayland")
    monkeypatch.setenv("XDG_CURRENT_DESKTOP", "KDE")
    monkeypatch.setattr(factory.shutil, "which", lambda name: "/usr/bin/spectacle" if name == "spectacle" else None)
    monkeypatch.setattr(wayland, "portal_dependency_available", lambda: False)
    caps = factory.runtime_capabilities("real")["real_desktop"]
    assert caps["available"] is False
    assert caps["input"] is None
    assert any("dbus-fast" in note for note in caps["notes"])


def test_factory_selects_wayland_runtime_on_kde(monkeypatch):
    monkeypatch.setenv("WAYLAND_DISPLAY", "wayland-0")
    monkeypatch.setenv("XDG_SESSION_TYPE", "wayland")
    monkeypatch.setenv("XDG_CURRENT_DESKTOP", "KDE")

    class FakeWaylandRuntime:
        pass

    monkeypatch.setattr(wayland, "WaylandRuntime", FakeWaylandRuntime)
    assert isinstance(factory.create_runtime("real"), FakeWaylandRuntime)


def test_driver_stream_size_connects_lazily():
    fake = FakePortal()
    fake.stream_size = (7314, 1440)  # type: ignore[attr-defined]
    driver = make_driver(fake)
    try:
        assert driver.stream_size() == (7314, 1440)
        assert fake.connected == 1
        assert driver.stream_size() == (7314, 1440)
        assert fake.connected == 1
    finally:
        driver.close()


class FakeShotDriver:
    def __init__(self, size: tuple[int, int], stream: tuple[int, int] | None) -> None:
        self.size = size
        self.stream = stream

    def screenshot(self) -> Image.Image:
        return Image.new("RGB", self.size, "white")

    def connected_stream_size(self):
        return self.stream

    def stream_size(self):
        return self.stream


def test_runtime_capture_aligns_to_portal_stream_size():
    rt = make_runtime(FakeShotDriver((8, 6), (4, 3)))  # type: ignore[arg-type]
    rt._size = (8, 6)
    image = rt._capture_linux()
    assert image.size == (4, 3)
    assert rt._size == (4, 3)


def test_runtime_capture_keeps_non_uniform_scale():
    rt = make_runtime(FakeShotDriver((8, 6), (4, 2)))  # type: ignore[arg-type]
    rt._size = (8, 6)
    image = rt._capture_linux()
    assert image.size == (8, 6)
    assert rt._size == (8, 6)


def test_runtime_capture_without_stream_size_keeps_image():
    rt = make_runtime(FakeShotDriver((8, 6), None))  # type: ignore[arg-type]
    rt._size = (8, 6)
    image = rt._capture_linux()
    assert image.size == (8, 6)


def test_screenshot_prefers_portal_stream(monkeypatch):
    fake = FakePortal()
    driver = make_driver(fake)
    buf = io.BytesIO()
    Image.new("RGB", (5, 4), "blue").save(buf, format="JPEG")
    seen: list[tuple[int, int]] = []

    def fake_capture(fd: int, node_id: int) -> bytes:
        seen.append((fd, node_id))
        return buf.getvalue()

    monkeypatch.setattr(driver, "_gst_capture", fake_capture)
    try:
        image = driver.screenshot()
    finally:
        driver.close()
    assert image.size == (5, 4)
    assert seen and seen[0][1] == 7
    assert ("open_pipe_wire_remote",) in fake.calls


def test_screenshot_falls_back_to_spectacle_when_portal_fails(monkeypatch):
    driver = wayland.WaylandDriver()
    monkeypatch.setattr(driver, "_portal_screenshot", lambda: (_ for _ in ()).throw(RuntimeError("no portal")))
    monkeypatch.setattr(driver, "_spectacle_screenshot", lambda: Image.new("RGB", (2, 2), "red"))
    try:
        assert driver.screenshot().size == (2, 2)
    finally:
        driver.close()


def test_default_factory_receives_token_path(monkeypatch):
    captured = {}

    class RecordingPortal(FakePortal):
        def __init__(self, token_path=None, timeout=120.0):
            super().__init__()
            captured["token_path"] = token_path
            captured["timeout"] = timeout
            self.stream_size = (640, 480)

    monkeypatch.setattr(wayland, "PortalInput", RecordingPortal)
    token = Path("/tmp/example-portal-token")
    driver = wayland.WaylandDriver(token_path=token)
    try:
        assert driver.stream_size() == (640, 480)
    finally:
        driver.close()
    assert captured["token_path"] == token
