"""Remote desktop window layout helper for Windows (ctypes user32/kernel32).

Usage:
  python window_control.py tile_ai
  python window_control.py focus_antigravity
  python window_control.py focus_codex
  python window_control.py focus_workbench
  python window_control.py hide_qr
  python window_control.py focus_window <hwnd>
"""
import ctypes
from ctypes import wintypes
import json
import os
import sys

user32 = ctypes.windll.user32
kernel32 = ctypes.windll.kernel32

SW_RESTORE = 9
SW_SHOW = 5
SW_MINIMIZE = 6
SPI_GETWORKAREA = 0x0030
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
SWP_SHOWWINDOW = 0x0040
SWP_NOZORDER = 0x0004


class RECT(ctypes.Structure):
    _fields_ = [
        ("left", wintypes.LONG),
        ("top", wintypes.LONG),
        ("right", wintypes.LONG),
        ("bottom", wintypes.LONG),
    ]


def get_work_area() -> tuple[int, int, int, int]:
    rect = RECT()
    ok = user32.SystemParametersInfoW(SPI_GETWORKAREA, 0, ctypes.byref(rect), 0)
    if ok:
        return rect.left, rect.top, rect.right - rect.left, rect.bottom - rect.top
    return 0, 0, user32.GetSystemMetrics(0), user32.GetSystemMetrics(1)


def get_process_exe_name(hwnd: int) -> str:
    pid = wintypes.DWORD(0)
    user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    if not pid.value:
        return ""
    handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid.value)
    if not handle:
        return ""
    try:
        buf = ctypes.create_unicode_buffer(512)
        size = wintypes.DWORD(512)
        if kernel32.QueryFullProcessImageNameW(handle, 0, buf, ctypes.byref(size)):
            return os.path.basename(buf.value).lower()
        return ""
    finally:
        kernel32.CloseHandle(handle)


def get_window_title(hwnd: int) -> str:
    length = user32.GetWindowTextLengthW(hwnd)
    if length <= 0:
        return ""
    buf = ctypes.create_unicode_buffer(length + 1)
    user32.GetWindowTextW(hwnd, buf, length + 1)
    return buf.value.strip()


def enum_app_windows() -> list[dict]:
    results = []

    @ctypes.WINFUNCTYPE(ctypes.c_bool, wintypes.HWND, wintypes.LPARAM)
    def callback(hwnd, _):
        if not user32.IsWindowVisible(hwnd):
            return True
        title = get_window_title(hwnd)
        if not title:
            return True
        rect = RECT()
        user32.GetWindowRect(hwnd, ctypes.byref(rect))
        w = rect.right - rect.left
        h = rect.bottom - rect.top
        # Keep minimized windows too (their rect can be negative/small) so we can restore them
        is_min = bool(user32.IsIconic(hwnd))
        if not is_min and (w < 260 or h < 180):
            return True
        exe = get_process_exe_name(hwnd)
        results.append({"hwnd": int(hwnd), "title": title, "exe": exe, "w": w, "h": h, "minimized": is_min})
        return True

    user32.EnumWindows(callback, 0)
    return results


def bring_to_front(hwnd: int) -> None:
    if user32.IsIconic(hwnd):
        user32.ShowWindow(hwnd, SW_RESTORE)
    else:
        user32.ShowWindow(hwnd, SW_SHOW)

    fg = user32.GetForegroundWindow()
    if fg and fg != hwnd:
        cur_tid = kernel32.GetCurrentThreadId()
        fg_tid = user32.GetWindowThreadProcessId(fg, None)
        user32.AttachThreadInput(cur_tid, fg_tid, True)
        try:
            user32.SetForegroundWindow(hwnd)
            user32.BringWindowToTop(hwnd)
        finally:
            user32.AttachThreadInput(cur_tid, fg_tid, False)
    else:
        user32.SetForegroundWindow(hwnd)
        user32.BringWindowToTop(hwnd)


def place_window(hwnd: int, x: int, y: int, w: int, h: int) -> None:
    user32.ShowWindow(hwnd, SW_RESTORE)
    user32.SetWindowPos(hwnd, 0, x, y, w, h, SWP_SHOWWINDOW | SWP_NOZORDER)
    bring_to_front(hwnd)


def find_targets(windows: list[dict]) -> tuple[dict | None, dict | None, dict | None, list[dict]]:
    agy_win = None
    codex_win = None
    wb_win = None
    qr_wins = []

    for win in windows:
        exe = win["exe"]
        title = win["title"]
        title_low = title.lower()
        if "扫码连接双模工作台" in title:
            qr_wins.append(win)
            continue
        if not wb_win and "双模工作台" in title:
            wb_win = win
            continue
        if not agy_win and (exe == "antigravity.exe" or "antigravity" in title_low):
            agy_win = win
            continue
        if not codex_win and (
            exe in ("codex.exe", "chatgpt.exe")
            or (("codex" in title_low or title_low == "chatgpt") and exe not in ("antigravity.exe", "chrome.exe", "msedge.exe"))
        ):
            codex_win = win

    return agy_win, codex_win, wb_win, qr_wins


def main() -> int:
    action = sys.argv[1] if len(sys.argv) >= 2 else "tile_ai"
    windows = enum_app_windows()
    agy_win, codex_win, wb_win, qr_wins = find_targets(windows)

    qr_hidden = 0
    if action in ("hide_qr", "tile_ai", "focus_antigravity", "focus_codex", "focus_workbench"):
        for qw in qr_wins:
            user32.ShowWindow(qw["hwnd"], SW_MINIMIZE)
            qr_hidden += 1

    if action == "hide_qr":
        msg = f"已收起 {qr_hidden} 个扫码页面" if qr_hidden else "未发现正在显示的扫码页面"
    elif action == "focus_antigravity":
        if agy_win:
            bring_to_front(agy_win["hwnd"])
            msg = "已将 Antigravity 置顶显示"
        else:
            msg = "未检测到打开的 Antigravity 窗口"
    elif action == "focus_codex":
        if codex_win:
            bring_to_front(codex_win["hwnd"])
            msg = "已将 Codex 置顶显示"
        else:
            msg = "未检测到打开的 Codex 窗口"
    elif action == "focus_workbench":
        if wb_win:
            bring_to_front(wb_win["hwnd"])
            msg = "已将电脑端实时工作台置顶显示"
        else:
            msg = "未检测到打开的实时工作台浏览器窗口"
    elif action == "focus_window":
        if len(sys.argv) < 3:
            print(json.dumps({"ok": False, "error": "missing hwnd"}, ensure_ascii=False))
            return 1
        hwnd = int(sys.argv[2])
        bring_to_front(hwnd)
        msg = "已置顶目标窗口"
    elif action == "tile_ai":
        wx, wy, ww, wh = get_work_area()
        half = ww // 2
        if agy_win and codex_win:
            place_window(agy_win["hwnd"], wx, wy, half, wh)
            place_window(codex_win["hwnd"], wx + half, wy, ww - half, wh)
            msg = "已将 Antigravity（左）与 Codex（右）并排置顶"
        elif agy_win:
            bring_to_front(agy_win["hwnd"])
            msg = "已置顶 Antigravity（未检测到 Codex 窗口）"
        elif codex_win:
            bring_to_front(codex_win["hwnd"])
            msg = "已置顶 Codex（未检测到 Antigravity 窗口）"
        else:
            msg = "未检测到 Antigravity 或 Codex 窗口"
    else:
        print(json.dumps({"ok": False, "error": f"unknown action: {action}"}, ensure_ascii=False))
        return 1

    print(
        json.dumps(
            {
                "ok": True,
                "message": msg,
                "found": {
                    "antigravity": bool(agy_win),
                    "codex": bool(codex_win),
                    "workbench": bool(wb_win),
                    "qrHidden": qr_hidden,
                },
            },
            ensure_ascii=False,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
