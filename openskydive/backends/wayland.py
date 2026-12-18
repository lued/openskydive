"""KDE Plasma Wayland runtime: XDG RemoteDesktop input + Spectacle capture.

Wayland deliberately blocks ``xdotool``/XTEST input.  On KDE Plasma the portable
path is the XDG desktop portal: a ``RemoteDesktop`` session gives absolute
pointer motion, buttons, scroll and keysym input, and a one-time consent dialog
grants it.  ``ScreenCast`` in the same session supplies the stream handle that
absolute pointer coordinates are relative to.  A single-use restore token keeps
the dialog from reopening.

Screen capture uses Spectacle (``spectacle -f -b -n -p -o ...``), which works on
KDE Wayland without a portal prompt.  It is a synchronous CLI call; a future
backend can consume the ScreenCast PipeWire stream for higher frame rates.

The portal protocol and the keysym/Unicode rule follow the public XDG portal
specification; the KDE-tested sequence matches the MIT-licensed reference
implementation in ``wayland-computer-use``.
"""

from __future__ import annotations

import asyncio
import os
import shutil
import subprocess
import tempfile
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Callable

from PIL import Image

from ..actions import Action
from ..config import default_home
from .base import ActionResult
from .real import RealRuntime

PORTAL_BUS = "org.freedesktop.portal.Desktop"
PORTAL_PATH = "/org/freedesktop/portal/desktop"

# evdev button codes
BTN = {"left": 0x110, "right": 0x111, "middle": 0x112}

# X11 keysymdef special keys (also accepted by xdg-desktop-portal
# NotifyKeyboardKeysym).
KEYSYM = {
    "ctrl": 0xFFE3,
    "control": 0xFFE3,
    "ctrl_l": 0xFFE3,
    "shift": 0xFFE1,
    "shift_l": 0xFFE1,
    "alt": 0xFFE9,
    "alt_l": 0xFFE9,
    "super": 0xFFEB,
    "meta": 0xFFEB,
    "cmd": 0xFFEB,
    "win": 0xFFEB,
    "super_l": 0xFFEB,
    "return": 0xFF0D,
    "enter": 0xFF0D,
    "esc": 0xFF1B,
    "escape": 0xFF1B,
    "tab": 0xFF09,
    "space": 0x0020,
    "backspace": 0xFF08,
    "delete": 0xFFFF,
    "del": 0xFFFF,
    "insert": 0xFF63,
    "home": 0xFF50,
    "end": 0xFF57,
    "pageup": 0xFF55,
    "prior": 0xFF55,
    "pagedown": 0xFF56,
    "next": 0xFF56,
    "up": 0xFF52,
    "down": 0xFF54,
    "left": 0xFF51,
    "right": 0xFF53,
    "capslock": 0xFFE5,
    "print": 0xFF61,
    "pause": 0xFF13,
    "menu": 0xFF67,
}
for _n in range(1, 13):
    KEYSYM[f"f{_n}"] = 0xFFBE + _n - 1

# Linux modifier aliases used by model prompts ("primary" = Ctrl).
_MODIFIERS = {
    "ctrl": "ctrl",
    "control": "ctrl",
    "primary": "ctrl",
    "alt": "alt",
    "shift": "shift",
    "super": "super",
    "meta": "super",
    "cmd": "super",
    "win": "super",
    "command": "super",
}


def is_wayland_session(env: dict[str, str] | None = None) -> bool:
    """True when the current login session is Wayland."""
    e = os.environ if env is None else env
    display = (e.get("WAYLAND_DISPLAY") or "").strip()
    session = (e.get("XDG_SESSION_TYPE") or "").strip().lower()
    return bool(display) and session in ("", "wayland")


def is_kde_wayland(env: dict[str, str] | None = None) -> bool:
    """True for a KDE Plasma Wayland session (where the portal+KWin path applies)."""
    if not is_wayland_session(env):
        return False
    e = os.environ if env is None else env
    desktop = (e.get("XDG_CURRENT_DESKTOP") or "").lower()
    return "kde" in desktop or (e.get("KDE_FULL_SESSION") or "").lower() in {"true", "1"}


def portal_dependency_available() -> bool:
    """Whether the Python D-Bus client needed for RemoteDesktop is importable."""
    try:
        import dbus_fast  # noqa: F401
    except Exception:  # noqa: BLE001
        return False
    return True


def char_keysym(ch: str) -> int:
    """Keysym for a character; the portal's Unicode rule covers non-Latin text."""
    cp = ord(ch)
    if 0x20 <= cp <= 0x7E:
        return cp
    return 0x01000000 | cp


def parse_chord(combo: str) -> list[int]:
    """Translate ``"ctrl+shift+t"`` into the keysyms to press in order.

    Raises ValueError for an empty chord or an unknown multi-character key.
    """
    parts = [p.strip().lower() for p in (combo or "").replace(" ", "+").split("+") if p.strip()]
    if not parts:
        raise ValueError("empty key chord")
    syms: list[int] = []
    for part in parts:
        if part in _MODIFIERS:
            syms.append(KEYSYM[_MODIFIERS[part]])
        elif part in KEYSYM:
            syms.append(KEYSYM[part])
        elif len(part) == 1:
            syms.append(char_keysym(part))
        else:
            raise ValueError(f"unknown key: {part}")
    return syms


class PortalError(RuntimeError):
    """A portal request failed or was not granted."""


class PortalInput:
    """Async RemoteDesktop + ScreenCast session over ``dbus-fast``."""

    def __init__(self, token_path: Path | None = None, timeout: float = 120.0) -> None:
        self.token_path = token_path
        self.timeout = timeout
        self.bus: Any = None
        self.rd: Any = None  # org.freedesktop.portal.RemoteDesktop
        self.sc: Any = None  # org.freedesktop.portal.ScreenCast
        self.session: str | None = None
        self.stream_id: int | None = None
        self.streams: list[Any] = []
        self.stream_props: dict[str, Any] = {}
        self.stream_size: tuple[int, int] | None = None
        self._counter = 0

    async def _request(self, call: Callable[..., Any], *args: Any, options: dict[str, Any]) -> dict[str, Any]:
        from dbus_fast import Variant
        from dbus_fast.constants import MessageType

        token = f"openskydive{uuid.uuid4().hex[:12]}"
        options = dict(options)
        options["handle_token"] = Variant("s", token)
        sender = self.bus.unique_name.lstrip(":").replace(".", "_")
        request_path = f"{PORTAL_PATH}/request/{sender}/{token}"

        fut: asyncio.Future = asyncio.get_running_loop().create_future()

        def handler(msg: Any) -> None:
            if (
                msg.message_type == MessageType.SIGNAL
                and msg.path == request_path
                and msg.member == "Response"
                and not fut.done()
            ):
                code, results = msg.body
                fut.set_result((code, results))

        self.bus.add_message_handler(handler)
        try:
            await call(*args, options)
            code, results = await asyncio.wait_for(fut, timeout=self.timeout)
        finally:
            self.bus.remove_message_handler(handler)
        if code != 0:
            raise PortalError(f"portal refused (code {code}) — permission not granted")
        return results

    async def connect(self) -> None:
        from dbus_fast import Variant
        from dbus_fast.aio import MessageBus

        self.bus = await MessageBus(negotiate_unix_fd=True).connect()
        intro = await self.bus.introspect(PORTAL_BUS, PORTAL_PATH)
        proxy = self.bus.get_proxy_object(PORTAL_BUS, PORTAL_PATH, intro)
        self.rd = proxy.get_interface("org.freedesktop.portal.RemoteDesktop")
        self.sc = proxy.get_interface("org.freedesktop.portal.ScreenCast")

        results = await self._request(
            self.rd.call_create_session,
            options={"session_handle_token": Variant("s", f"openskydive{uuid.uuid4().hex[:8]}")},
        )
        self.session = results["session_handle"].value

        select_opts: dict[str, Any] = {
            "types": Variant("u", 3),  # 1 keyboard | 2 pointer
            "persist_mode": Variant("u", 2),  # remember until revoked
        }
        token_file = self.token_path
        if token_file is not None and token_file.exists():
            token = token_file.read_text().strip()
            if token:
                select_opts["restore_token"] = Variant("s", token)
        await self._request(self.rd.call_select_devices, self.session, options=select_opts)

        # The portal needs a screen stream for absolute pointer coordinates.
        await self._request(
            self.sc.call_select_sources,
            self.session,
            options={"types": Variant("u", 1), "cursor_mode": Variant("u", 1)},
        )

        results = await self._request(self.rd.call_start, self.session, "", options={})
        token = results.get("restore_token")
        if token is not None and token_file is not None:
            token_file.parent.mkdir(parents=True, exist_ok=True)
            try:
                os.chmod(token_file.parent, 0o700)
            except OSError:
                pass
            fd = os.open(token_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w") as handle:
                handle.write(token.value)
            try:
                os.chmod(token_file, 0o600)
            except OSError:
                pass

        streams = results.get("streams")
        if streams is None or not streams.value:
            raise PortalError("portal returned no screen stream; absolute pointer input is unavailable")
        self.streams = list(streams.value)
        self.stream_id = self.streams[0][0]
        props = self.streams[0][1] if len(self.streams[0]) > 1 else {}
        self.stream_props = {
            str(k): (v.value if hasattr(v, "value") else v) for k, v in (props or {}).items()
        }
        size = self.stream_props.get("size")
        if isinstance(size, (tuple, list)) and len(size) == 2:
            self.stream_size = (int(size[0]), int(size[1]))

    async def open_pipe_wire_remote(self) -> int:
        """Open a PipeWire remote fd for the negotiated ScreenCast stream."""
        if self.sc is None or self.session is None or self.stream_id is None:
            raise PortalError("no active portal ScreenCast session")
        fd = await self.sc.call_open_pipe_wire_remote(self.session, {})
        if not isinstance(fd, int) or isinstance(fd, bool) or fd < 0:
            raise PortalError(f"portal did not return a PipeWire fd: {fd!r}")
        return fd

    async def disconnect(self) -> None:
        bus, self.bus = self.bus, None
        self.rd = self.sc = self.session = self.stream_id = None
        self.streams = []
        self.stream_props = {}
        self.stream_size = None
        if bus is not None:
            try:
                await bus.disconnect()
            except Exception:  # noqa: BLE001
                pass

    # -- primitives ---------------------------------------------------------
    async def move(self, x: float, y: float) -> None:
        await self.rd.call_notify_pointer_motion_absolute(
            self.session, {}, self.stream_id, float(x), float(y)
        )

    async def button(self, code: int, pressed: bool) -> None:
        await self.rd.call_notify_pointer_button(self.session, {}, code, 1 if pressed else 0)

    async def keysym(self, sym: int, pressed: bool) -> None:
        await self.rd.call_notify_keyboard_keysym(self.session, {}, sym, 1 if pressed else 0)

    async def axis(self, dy: float) -> None:
        await self.rd.call_notify_pointer_axis(self.session, {}, 0.0, float(dy))


async def _noop() -> None:
    return None


class WaylandDriver:
    """Synchronous facade over :class:`PortalInput` plus Spectacle screenshots."""

    def __init__(
        self,
        token_path: Path | None = None,
        *,
        portal_factory: Callable[[], PortalInput] | None = None,
        screenshot_timeout: float = 15.0,
        screenshot_tries: int = 3,
    ) -> None:
        self.token_path = token_path
        self._custom_portal = portal_factory is not None
        self.portal_factory = portal_factory or (lambda: PortalInput(token_path=token_path))
        self.screenshot_timeout = screenshot_timeout
        self.screenshot_tries = screenshot_tries
        self._portal: Any = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._thread: threading.Thread | None = None
        self._loop_lock = threading.Lock()
        self._lock = threading.RLock()

    # -- background loop -----------------------------------------------------
    def _ensure_loop(self) -> asyncio.AbstractEventLoop:
        with self._loop_lock:
            if self._loop is not None:
                return self._loop
            loop = asyncio.new_event_loop()

            def run() -> None:
                asyncio.set_event_loop(loop)
                loop.run_forever()

            thread = threading.Thread(target=run, name="openskydive-wayland-portal", daemon=True)
            thread.start()
            self._loop = loop
            self._thread = thread
            return loop

    def _run(self, coro: Any, timeout: float = 130.0) -> Any:
        loop = self._ensure_loop()
        return asyncio.run_coroutine_threadsafe(coro, loop).result(timeout=timeout)

    async def _ensure_portal(self) -> Any:
        if self._portal is not None:
            return self._portal
        if not self._custom_portal and not portal_dependency_available():
            raise PortalError("Wayland input needs the `dbus-fast` package: pip install 'openskydive[wayland]'")
        portal = self.portal_factory()
        await portal.connect()
        self._portal = portal
        return portal

    def _with_portal(self, op: Callable[[Any], Any], timeout: float = 130.0) -> Any:
        with self._lock:
            async def run() -> Any:
                portal = await self._ensure_portal()
                return await op(portal)

            try:
                return self._run(run(), timeout=timeout)
            except BaseException:
                # A broken portal session must not wedge every later action.
                self._drop_portal()
                raise

    def _drop_portal(self) -> None:
        portal, self._portal = self._portal, None
        if portal is not None and self._loop is not None:
            try:
                asyncio.run_coroutine_threadsafe(portal.disconnect(), self._loop).result(timeout=2.0)
            except Exception:  # noqa: BLE001
                pass

    def connected_stream_size(self) -> tuple[int, int] | None:
        """Logical portal stream size if already connected (never opens a session)."""
        with self._lock:
            portal = self._portal
        size = getattr(portal, "stream_size", None) if portal is not None else None
        if isinstance(size, (tuple, list)) and len(size) == 2:
            return int(size[0]), int(size[1])
        return None

    def stream_size(self) -> tuple[int, int] | None:
        """Logical size of the portal's shared stream, connecting the session if needed.

        KDE returns one combined desktop stream.  Screenshot pixels may be
        scaled relative to it (Spectacle captured 2x on a mixed-DPI desktop),
        so callers should resize captures to this size before mapping clicks.
        """
        with self._lock:
            if self._portal is None:
                try:
                    self._with_portal(lambda _portal: _noop(), timeout=130.0)
                except Exception:  # noqa: BLE001
                    return None
            size = getattr(self._portal, "stream_size", None)
        if isinstance(size, (tuple, list)) and len(size) == 2:
            return int(size[0]), int(size[1])
        return None

    def close(self) -> None:
        with self._lock:
            self._drop_portal()
            loop, self._loop = self._loop, None
            thread, self._thread = self._thread, None
        if loop is not None:
            try:
                loop.call_soon_threadsafe(loop.stop)
            except Exception:  # noqa: BLE001
                pass
        if thread is not None:
            thread.join(timeout=2.0)

    # -- input ---------------------------------------------------------------
    def move(self, x: int, y: int) -> None:
        self._with_portal(lambda p: p.move(x, y), timeout=10.0)

    def click(self, x: int, y: int, button: str = "left", count: int = 1) -> None:
        code = BTN.get(button, BTN["left"])

        async def op(portal: Any) -> None:
            await portal.move(x, y)
            await asyncio.sleep(0.02)
            for i in range(max(1, count)):
                await portal.button(code, True)
                await asyncio.sleep(0.015)
                await portal.button(code, False)
                if i + 1 < count:
                    await asyncio.sleep(0.06)

        self._with_portal(op, timeout=15.0)

    def drag(self, x: int, y: int, to_x: int, to_y: int) -> None:
        async def op(portal: Any) -> None:
            await portal.move(x, y)
            await asyncio.sleep(0.02)
            await portal.button(BTN["left"], True)
            try:
                steps = 8
                for i in range(1, steps + 1):
                    await portal.move(x + (to_x - x) * i / steps, y + (to_y - y) * i / steps)
                    await asyncio.sleep(0.01)
            finally:
                await portal.button(BTN["left"], False)

        self._with_portal(op, timeout=20.0)

    def scroll(self, amount: int) -> None:
        if not amount:
            return

        async def op(portal: Any) -> None:
            # 120 is one wheel notch in the portal's smooth-scroll units.
            await portal.axis(120.0 * int(amount))

        self._with_portal(op, timeout=15.0)

    def type_text(self, text: str) -> None:
        if not text:
            return

        async def op(portal: Any) -> None:
            for ch in text:
                if ch in "\r\n":
                    sym = KEYSYM["return"]
                elif ch == "\t":
                    sym = KEYSYM["tab"]
                else:
                    sym = char_keysym(ch)
                await portal.keysym(sym, True)
                await portal.keysym(sym, False)
                await asyncio.sleep(0.004)

        self._with_portal(op, timeout=max(15.0, len(text) * 0.05 + 10.0))

    def key(self, combo: str) -> None:
        syms = parse_chord(combo)

        async def op(portal: Any) -> None:
            for sym in syms:
                await portal.keysym(sym, True)
                await asyncio.sleep(0.005)
            for sym in reversed(syms):
                await portal.keysym(sym, False)
                await asyncio.sleep(0.005)

        self._with_portal(op, timeout=15.0)

    # -- capture -------------------------------------------------------------
    def _gst_capture(self, fd: int, node_id: int) -> bytes:
        """Pull one frame from the portal PipeWire stream via gst-launch."""
        gst = shutil.which("gst-launch-1.0")
        if not gst:
            raise RuntimeError("gst-launch-1.0 is required for portal screen capture")
        cmd = [
            gst, "-q",
            "pipewiresrc", f"fd={fd}", f"path={node_id}", "always-copy=true", "num-buffers=1",
            "!", "videoconvert", "!",
            "video/x-raw,format=I420", "!", "jpegenc", "quality=85", "!", "fdsink", "fd=1",
        ]
        proc = subprocess.run(
            cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            timeout=self.screenshot_timeout, check=False, pass_fds=(fd,),
        )
        if proc.returncode != 0 or not proc.stdout:
            err = (proc.stderr or b"").decode(errors="replace").strip().splitlines()
            raise RuntimeError(f"portal capture failed (rc={proc.returncode}): {err[-1] if err else 'no data'}")
        return proc.stdout

    def _portal_screenshot(self) -> Image.Image:
        """Capture the portal ScreenCast stream (no Spectacle, no resize)."""

        async def op(portal: Any) -> bytes:
            fd = await portal.open_pipe_wire_remote()
            try:
                return await asyncio.to_thread(self._gst_capture, fd, portal.stream_id)
            finally:
                try:
                    os.close(fd)
                except OSError:
                    pass

        data = self._with_portal(op, timeout=self.screenshot_timeout + 5.0)
        from io import BytesIO

        with Image.open(BytesIO(data)) as im:
            return im.convert("RGB")

    def screenshot(self) -> Image.Image:
        """Capture via the portal screen stream, falling back to Spectacle."""
        try:
            return self._portal_screenshot()
        except Exception:  # noqa: BLE001
            return self._spectacle_screenshot()

    def _spectacle_screenshot(self) -> Image.Image:
        """Capture the full screen with Spectacle, retrying single-instance misses."""
        spectacle = shutil.which("spectacle")
        if not spectacle:
            raise RuntimeError("spectacle is required for KDE Wayland screen capture (install spectacle).")
        last = "spectacle produced no image"
        for attempt in range(max(1, self.screenshot_tries)):
            fd, path = tempfile.mkstemp(prefix="openskydive-shot-", suffix=".png")
            os.close(fd)
            try:
                os.unlink(path)
                # -p includes the pointer so the model can see where it landed.
                proc = subprocess.run(
                    [spectacle, "-f", "-b", "-n", "-p", "-o", path],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=self.screenshot_timeout,
                    check=False,
                )
                if proc.returncode != 0:
                    last = f"spectacle exited with code {proc.returncode}"
                elif not os.path.exists(path) or os.path.getsize(path) == 0:
                    last = "spectacle wrote no file (another copy may be busy)"
                else:
                    with Image.open(path) as im:
                        return im.convert("RGB")
            except subprocess.TimeoutExpired:
                last = f"spectacle did not answer within {self.screenshot_timeout}s"
            finally:
                try:
                    os.unlink(path)
                except OSError:
                    pass
            if attempt + 1 < self.screenshot_tries:
                time.sleep(0.35)
        raise RuntimeError(f"no screenshot after {self.screenshot_tries} tries: {last}")


class WaylandRuntime(RealRuntime):
    """Real desktop runtime for KDE Plasma Wayland (portal input + Spectacle)."""

    mode = "real"
    supports_takeover_abort = False

    def __init__(self) -> None:
        self._wayland_driver: WaylandDriver | None = None
        self._wayland_pid = os.getpid()
        super().__init__()

    def _get_wayland_driver(self) -> WaylandDriver:
        if self._wayland_driver is None:
            token = default_home() / "portal-restore-token"
            self._wayland_driver = WaylandDriver(token_path=token)
        return self._wayland_driver

    # Runtime surface --------------------------------------------------------
    def _capture_linux(self) -> Image.Image:
        driver = self._get_wayland_driver()
        image = driver.screenshot()
        target = driver.connected_stream_size()
        if target and target != image.size:
            sx = image.width / target[0]
            sy = image.height / target[1]
            # Only a uniform scale is safe; mixed-DPI layouts should not be
            # stretched silently.
            if sx > 0 and sy > 0 and abs(sx - sy) <= max(sx, sy) * 0.02:
                image = image.resize(target, Image.Resampling.BILINEAR)
        self._size = image.size
        return image

    def _execute_linux(self, action: Action, speed: int) -> ActionResult:
        t = action.type
        try:
            driver = self._get_wayland_driver()
            if t == "open_app":
                raw = (action.text or "").strip()
                if not raw:
                    return ActionResult(False, "Missing app name for open_app.")
                exe = shutil.which(raw)
                if exe:
                    subprocess.Popen([exe], close_fds=True)
                else:
                    xdg_open = shutil.which("xdg-open")
                    if not xdg_open:
                        return ActionResult(False, "`xdg-open` is required to open apps or links.")
                    subprocess.run([xdg_open, raw], check=True, timeout=10, capture_output=True)
                time.sleep(0.35)
                return ActionResult(True, f"Opened {raw}.")
            if t in {"click", "double_click", "right_click"}:
                if action.x is None or action.y is None:
                    return ActionResult(False, "Missing click coordinates.")
                button = "right" if t == "right_click" else "left"
                count = 2 if t == "double_click" else 1
                driver.click(int(action.x), int(action.y), button=button, count=count)
                return ActionResult(True, f"{t.replace('_', ' ')} at ({action.x}, {action.y}).")
            if t == "move":
                if action.x is None or action.y is None:
                    return ActionResult(False, "Missing move coordinates.")
                driver.move(int(action.x), int(action.y))
                return ActionResult(True, f"Moved cursor to ({action.x}, {action.y}).")
            if t == "drag":
                if action.x is None or action.y is None or action.to_x is None or action.to_y is None:
                    return ActionResult(False, "Missing drag coordinates.")
                driver.drag(int(action.x), int(action.y), int(action.to_x), int(action.to_y))
                return ActionResult(True, f"Dragged to ({action.to_x}, {action.to_y}).")
            if t == "scroll":
                if action.x is not None and action.y is not None:
                    driver.move(int(action.x), int(action.y))
                amount = int(action.amount or 0)
                if amount == 0:
                    return ActionResult(True, "Scrolled 0.")
                driver.scroll(amount)
                return ActionResult(True, f"Scrolled {amount:+d}.")
            if t == "type":
                text = action.text or ""
                driver.type_text(text)
                return ActionResult(True, f"Typed {len(text)} characters.")
            if t == "key":
                driver.key(action.keys or "")
                return ActionResult(True, f"Pressed {action.keys}.")
        except Exception as exc:  # noqa: BLE001
            return ActionResult(False, f"Input injection failed: {type(exc).__name__}: {exc}")
        return ActionResult(False, f"Unsupported action: {t}")

    def close(self) -> None:
        driver, self._wayland_driver = self._wayland_driver, None
        if driver is not None:
            driver.close()
        super().close()
