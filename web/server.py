#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""OpenVSP AI R2 Web Workbench Server (stdlib HTTP + SSE + OpenVSP/VSPAERO backend).

Reproduces the Windows FLTK AIDesignWindow workflow as a cross-platform web studio:
- DeepSeek / GLM / Kimi / OpenAI / Custom OpenAI-compatible LLM & Offline rule engine
- Live SSE log streaming ([plan]/[status]/[tool]/[warn]/[error])
- Iterative design modification (modify=true, parent_model, parent_result)
- Genetic Algorithm (GA) aerodynamic optimization
- Document (.docx/.pdf/.xlsx/.txt) & .vsp3 case upload
- Real STL 3D mesh serving, polar/stability data, and Word .docx report download
- MCP server status & copy-pasteable MCP prompt generator
"""

from __future__ import annotations

import argparse
import base64
import json
import mimetypes
import os
import queue
import re
import signal
import subprocess
import sys
import threading
import time
import urllib.parse
import uuid
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
AI_ROOT = REPO_ROOT / "ai"
MCP_ROOT = REPO_ROOT / "mcp"
WEB_STATIC = Path(__file__).resolve().parent / "static"
OUTPUTS_ROOT = REPO_ROOT / "outputs"
WEB_RUNS_ROOT = OUTPUTS_ROOT / "web_runs"
WEB_UPLOADS_ROOT = OUTPUTS_ROOT / "web_uploads"
REPRO_ROOT = OUTPUTS_ROOT / "repro"

if str(AI_ROOT) not in sys.path:
    sys.path.insert(0, str(AI_ROOT))

from ai_design import providers as ai_providers  # noqa: E402
from ai_design.config import PROVIDER_PRESETS  # noqa: E402
from ai_design.vsp_bridge import find_openvsp_root, openvsp_version  # noqa: E402


# --------------------------------------------------------------------------- #
# Provider UI metadata (matching AIDesignWindow.cpp)
# --------------------------------------------------------------------------- #
UI_PROVIDERS = [
    {
        "id": "deepseek",
        "label": "DeepSeek",
        "base_url": "https://api.deepseek.com",
        "default_model": "deepseek-flash",
        "builtin_models": ["deepseek-flash", "deepseek-chat", "deepseek-reasoner", "deepseek-v4-pro"],
    },
    {
        "id": "glm",
        "label": "GLM (智谱)",
        "base_url": "https://open.bigmodel.cn/api/paas/v4",
        "default_model": "glm-5.3",
        "builtin_models": ["glm-5.3", "glm-5.3-flash", "glm-5.3-flashx", "glm-5.2"],
    },
    {
        "id": "kimi",
        "label": "Kimi (月之暗面)",
        "base_url": "https://api.moonshot.cn/v1",
        "default_model": "kimi-k3.1-pro",
        "builtin_models": ["kimi-k3.1-pro", "kimi-k3.1-pro-highspeed", "kimi-k3", "kimi-k2.7-code", "kimi-k2.6"],
    },
    {
        "id": "openai",
        "label": "GPT (OpenAI)",
        "base_url": "https://api.openai.com/v1",
        "default_model": "gpt-6-astra",
        "builtin_models": ["gpt-6-astra", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"],
    },
    {
        "id": "custom",
        "label": "自定义 / Custom",
        "base_url": "",
        "default_model": "",
        "builtin_models": [],
    },
]

PROMPT_PRESETS = [
    {
        "id": "vtail_50kg",
        "label": "50kg V尾长航时",
        "prompt": "设计一架最大起飞重量 50 kg、飞行高度 1000 m、巡航速度 25 m/s 的大展弦比固定翼无人机，采用 V 尾和电动机，生成 OpenVSP 模型并完成气动计算与设计报告。",
    },
    {
        "id": "conventional_25kg",
        "label": "25kg 常规布局",
        "prompt": "设计一架常规布局电动长航时无人机，最大起飞重量 25 kg，任务海拔 1000 m，巡航速度 25 m/s，失速速度不超过 20 m/s，有效载荷 5 kg，翼展不超过 4.5 m，展弦比 9；采用常规尾翼和电动动力。",
    },
    {
        "id": "flying_wing_25kg",
        "label": "25kg 飞翼布局",
        "prompt": "设计一架飞翼布局侦察无人机，最大起飞重量 25 kg，任务海拔 1000 m，巡航速度 25 m/s，失速速度不超过 20 m/s，有效载荷 5 kg，翼展 3.2 m，展弦比 7；采用飞翼布局、无独立尾翼和电动动力。",
    },
    {
        "id": "canard_25kg",
        "label": "25kg 鸭翼布局",
        "prompt": "设计一架鸭翼布局无人机，最大起飞重量 25 kg，任务海拔 1000 m，巡航速度 25 m/s，失速速度不超过 20 m/s，有效载荷 5 kg，翼展 3.2 m，展弦比 8；采用鸭翼在前、主翼在后、垂尾在尾部，电动机。",
    },
    {
        "id": "tandem_25kg",
        "label": "25kg 串列翼",
        "prompt": "设计一架串列翼布局无人机，最大起飞重量 25 kg，任务海拔 1000 m，巡航速度 25 m/s，失速速度不超过 20 m/s，有效载荷 5 kg，翼展 3.2 m，展弦比 8；采用前翼与后翼串列、垂尾在尾部，电动机。",
    },
    {
        "id": "modify_demo",
        "label": "自然语言迭代改型",
        "prompt": "在当前设计基础上修改：将展弦比提高到 11.5，机翼后掠角调整为 6 度，机身加长 10%，保持静稳定裕度 10%，重新建模、气动计算并生成报告。",
    },
]


# --------------------------------------------------------------------------- #
# Run registry & live job manager
# --------------------------------------------------------------------------- #
class ActiveJob:
    def __init__(self, run_id: str, run_dir: Path, proc: subprocess.Popen[str]):
        self.run_id = run_id
        self.run_dir = run_dir
        self.proc = proc
        self.started_at = time.time()
        self.done = False
        self.returncode: int | None = None
        self.logs: list[str] = []
        self.lock = threading.Lock()
        self.subscribers: list[queue.Queue[tuple[str, Any]]] = []
        self._thread = threading.Thread(target=self._reader, daemon=True)
        self._thread.start()

    def subscribe(self) -> tuple[list[str], queue.Queue[tuple[str, Any]], bool]:
        q: queue.Queue[tuple[str, Any]] = queue.Queue(maxsize=500)
        with self.lock:
            snapshot = list(self.logs)
            done = self.done
            if not done:
                self.subscribers.append(q)
        return snapshot, q, done

    def unsubscribe(self, q: queue.Queue[tuple[str, Any]]) -> None:
        with self.lock:
            if q in self.subscribers:
                self.subscribers.remove(q)

    def _emit(self, event: str, data: Any) -> None:
        with self.lock:
            if event == "log":
                self.logs.append(str(data))
            subs = list(self.subscribers)
        for q in subs:
            try:
                q.put_nowait((event, data))
            except queue.Full:
                pass

    def _reader(self) -> None:
        try:
            assert self.proc.stdout is not None
            for raw_line in self.proc.stdout:
                line = raw_line.rstrip("\r\n")
                if line:
                    self._emit("log", line)
            rc = self.proc.wait()
        except Exception as exc:  # noqa: BLE001
            self._emit("log", f"[error] 日志读取异常: {exc}")
            rc = -1
        with self.lock:
            self.returncode = rc
            self.done = True
            subs = list(self.subscribers)
        detail = _load_run_detail(self.run_id, self.run_dir)
        payload = {"run_id": self.run_id, "returncode": rc, "detail": detail}
        for q in subs:
            try:
                q.put_nowait(("done", payload))
            except queue.Full:
                pass

    def stop(self) -> None:
        if self.proc.poll() is None:
            try:
                self.proc.terminate()
                self.proc.wait(timeout=3)
            except Exception:  # noqa: BLE001
                try:
                    self.proc.kill()
                except Exception:  # noqa: BLE001
                    pass


_JOBS_LOCK = threading.Lock()
_ACTIVE_JOBS: dict[str, ActiveJob] = {}
_STATIC_RUN_MAP: dict[str, tuple[str, Path]] = {
    "repro-offline-vtail": ("50kg V尾长航时（复现）", REPRO_ROOT / "offline_demo"),
    "repro-conventional": ("25kg 常规布局（复现）", REPRO_ROOT / "layouts" / "conventional"),
    "repro-flying-wing": ("25kg 飞翼布局（复现）", REPRO_ROOT / "layouts" / "flying_wing"),
    "repro-canard": ("25kg 鸭翼布局（复现）", REPRO_ROOT / "layouts" / "canard"),
    "repro-tandem": ("25kg 串列翼布局（复现）", REPRO_ROOT / "layouts" / "tandem"),
    "repro-ga-demo": ("50kg 遗传算法优化（复现）", REPRO_ROOT / "ga_demo"),
}


def _safe_filename(name: str) -> str:
    cleaned = re.sub(r"[^0-9A-Za-z\u4e00-\u9fff._-]+", "_", Path(name).name).strip("._")
    return cleaned[:120] or "upload.bin"


def _resolve_run_dir(run_id: str) -> Path | None:
    if run_id in _STATIC_RUN_MAP:
        d = _STATIC_RUN_MAP[run_id][1]
        return d if d.is_dir() else None
    if re.fullmatch(r"[A-Za-z0-9_-]{3,80}", run_id):
        candidate = WEB_RUNS_ROOT / run_id
        if candidate.is_dir():
            return candidate
    return None


def _collect_files(run_dir: Path) -> list[dict[str, Any]]:
    files: list[dict[str, Any]] = []
    if not run_dir.is_dir():
        return files
    allowed_exts = {".vsp3", ".stl", ".docx", ".polar", ".stab", ".png", ".csv", ".json", ".log"}
    for item in sorted(run_dir.rglob("*")):
        if not item.is_file():
            continue
        if item.suffix.lower() not in allowed_exts:
            continue
        rel = item.relative_to(run_dir).as_posix()
        # Skip deeply nested per-generation GA scratch files unless top-level or figures
        if rel.startswith("ga_evals/"):
            continue
        files.append({
            "rel_path": rel,
            "name": item.name,
            "ext": item.suffix.lower(),
            "size_bytes": item.stat().st_size,
        })
    return files


def _pick_stl_rel(run_dir: Path, result: dict[str, Any]) -> str | None:
    exports = result.get("exports") or {}
    stl = exports.get("stl")
    if stl:
        p = Path(stl)
        if p.is_file():
            try:
                return p.relative_to(run_dir).as_posix()
            except ValueError:
                pass
    for name in ("ga_best_model.stl", "design_model.stl"):
        if (run_dir / name).is_file():
            return name
    for p in sorted(run_dir.glob("*.stl")):
        return p.name
    return None


def _pick_rel_path(run_dir: Path, raw_path: str | None) -> str | None:
    if not raw_path:
        return None
    p = Path(raw_path)
    if not p.is_file():
        return None
    try:
        return p.relative_to(run_dir).as_posix()
    except ValueError:
        return None


def _load_run_summary(run_id: str, title: str, run_dir: Path) -> dict[str, Any] | None:
    res_path = run_dir / "result.json"
    if not res_path.is_file():
        return None
    try:
        result = json.loads(res_path.read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001
        return None
    metrics = result.get("metrics") or {}
    geom = metrics.get("geometry") or {}
    sizing = geom.get("sizing") or {}
    aero = metrics.get("aero") or {}
    stab = metrics.get("stability") or {}
    design = metrics.get("design") or {}
    criteria = metrics.get("design_criteria") or metrics.get("criteria") or {}
    return {
        "run_id": run_id,
        "title": title,
        "preset": run_id in _STATIC_RUN_MAP,
        "ok": bool(result.get("ok")),
        "task": result.get("task") or "design",
        "mode": result.get("mode"),
        "configuration": design.get("configuration") or geom.get("configuration") or "conventional",
        "elapsed_s": result.get("elapsed_s"),
        "generated_at": result.get("generated_at"),
        "area_m2": sizing.get("area_m2") or (result.get("best") or {}).get("area_m2"),
        "span_m": sizing.get("span_m") or (result.get("best") or {}).get("span_m"),
        "cl_max": aero.get("cl_max") or (result.get("best") or {}).get("clmax"),
        "ld_max": aero.get("ld_max") or (result.get("best") or {}).get("cruise_ld"),
        "ld_cruise": aero.get("ld_cruise") or (result.get("best") or {}).get("cruise_ld"),
        "static_margin": stab.get("static_margin") if stab.get("static_margin") is not None else (result.get("best") or {}).get("sm"),
        "criteria_overall": criteria.get("overall"),
        "has_stl": _pick_stl_rel(run_dir, result) is not None,
        "has_report": _pick_rel_path(run_dir, result.get("report_path")) is not None,
    }


def _load_run_detail(run_id: str, run_dir: Path) -> dict[str, Any]:
    res_path = run_dir / "result.json"
    result: dict[str, Any] = {}
    if res_path.is_file():
        try:
            result = json.loads(res_path.read_text(encoding="utf-8"))
        except Exception:  # noqa: BLE001
            result = {}
    job_cfg: dict[str, Any] = {}
    for cfg_name in ("ai_job.json", "config.json"):
        cfg_file = run_dir / cfg_name
        if cfg_file.is_file():
            try:
                job_cfg = json.loads(cfg_file.read_text(encoding="utf-8"))
                job_cfg.pop("api_key", None)
                break
            except Exception:  # noqa: BLE001
                pass
    files = _collect_files(run_dir)
    stl_rel = _pick_stl_rel(run_dir, result)
    report_rel = _pick_rel_path(run_dir, result.get("report_path"))
    model_rel = _pick_rel_path(run_dir, result.get("model_path"))
    figures = [f["rel_path"] for f in files if f["ext"] == ".png"]
    return {
        "run_id": run_id,
        "title": _STATIC_RUN_MAP[run_id][0] if run_id in _STATIC_RUN_MAP else f"运行 {run_id}",
        "result": result,
        "job_config": job_cfg,
        "stl_url": f"/api/runs/{run_id}/files/{urllib.parse.quote(stl_rel)}" if stl_rel else None,
        "report_url": f"/api/runs/{run_id}/files/{urllib.parse.quote(report_rel)}" if report_rel else None,
        "model_url": f"/api/runs/{run_id}/files/{urllib.parse.quote(model_rel)}" if model_rel else None,
        "model_path": result.get("model_path"),
        "result_path": str(res_path) if res_path.is_file() else None,
        "figure_urls": [f"/api/runs/{run_id}/files/{urllib.parse.quote(p)}" for p in figures],
        "files": files,
    }


def _list_all_runs() -> list[dict[str, Any]]:
    runs: list[dict[str, Any]] = []
    # Web runs (newest first)
    if WEB_RUNS_ROOT.is_dir():
        for entry in sorted(WEB_RUNS_ROOT.iterdir(), key=lambda p: p.stat().st_mtime, reverse=True):
            if not entry.is_dir():
                continue
            item = _load_run_summary(entry.name, f"设计方案 {entry.name}", entry)
            if item:
                runs.append(item)
    # Reproduced reference runs
    for run_id, (title, folder) in _STATIC_RUN_MAP.items():
        if folder.is_dir():
            item = _load_run_summary(run_id, title, folder)
            if item:
                runs.append(item)
    return runs


def _build_mcp_info() -> dict[str, Any]:
    openvsp_root = find_openvsp_root() or os.environ.get("OPENVSP_ROOT", "")
    server_script = MCP_ROOT / "openvsp_mcp_server.py"
    install_script = MCP_ROOT / "install_mcp.py"
    py_paths = [
        str(Path(openvsp_root) / "python" / "openvsp"),
        str(Path(openvsp_root) / "python" / "degen_geom"),
        str(Path(openvsp_root) / "python" / "utilities"),
    ] if openvsp_root else []
    config_json = {
        "mcpServers": {
            "openvsp": {
                "command": sys.executable,
                "args": [str(server_script)],
                "env": {
                    "OPENVSP_ROOT": openvsp_root,
                    "OPENVSP_PYTHONPATH": os.pathsep.join(py_paths),
                },
            }
        }
    }
    prompt_text = f"""你是 OpenVSP 飞行器设计代理。请使用本机已安装的 OpenVSP AI R2 MCP 服务器完成飞行器建模、气动分析与设计报告任务。

【本机已就绪路径】
- Python: {sys.executable}
- OPENVSP_ROOT: {openvsp_root}
- MCP Server: {server_script}
- 安装器脚本: {install_script}

【可用核心 MCP 工具】
- openvsp_status / openvsp_new_model / openvsp_build_aircraft
- openvsp_get_geometry / openvsp_modify_parameter
- openvsp_run_vspaero（极曲线 + 静稳定裕度/导数）
- openvsp_export（.vsp3 / .stl / .csv） / openvsp_generate_report（中文 Word 报告）

【推荐工作流】
1. 调用 openvsp_status 确认 OpenVSP 3.51.3 与 VSPAERO 就绪；
2. 调用 openvsp_build_aircraft 建立参数化模型；
3. 调用 openvsp_run_vspaero 执行极曲线与静稳定性计算；
4. 根据静稳定裕度与升阻比指标调用 openvsp_modify_parameter 迭代修正；
5. 调用 openvsp_export 与 openvsp_generate_report 交付模型与中文设计报告。
"""
    return {
        "openvsp_root": openvsp_root,
        "python": sys.executable,
        "server_script": str(server_script),
        "install_command": f'"{sys.executable}" "{install_script}" --install --target all --json',
        "config_json": config_json,
        "prompt": prompt_text,
    }


# --------------------------------------------------------------------------- #
# HTTP Request Handler
# --------------------------------------------------------------------------- #
class WorkbenchHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt: str, *args: Any) -> None:  # quiet access logs
        pass

    def _send_json(self, payload: Any, status: int = 200) -> None:
        raw = json.dumps(payload, ensure_ascii=False, default=str).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(raw)

    def _send_file(self, path: Path, as_download: bool = False) -> None:
        if not path.is_file():
            self._send_json({"ok": False, "error": "file not found"}, status=404)
            return
        ctype, _ = mimetypes.guess_type(str(path))
        if path.suffix.lower() == ".stl":
            ctype = "application/octet-stream"
        elif path.suffix.lower() == ".vsp3":
            ctype = "application/xml"
        elif path.suffix.lower() == ".docx":
            ctype = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        elif not ctype:
            ctype = "application/octet-stream"
        data = path.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        if as_download:
            quoted = urllib.parse.quote(path.name)
            self.send_header("Content-Disposition", f"attachment; filename*=UTF-8''{quoted}")
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(data)

    def _read_json_body(self, max_bytes: int = 25 * 1024 * 1024) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length", "0") or "0")
        if length <= 0:
            return {}
        if length > max_bytes:
            raise ValueError("请求体超过限制（25 MB）")
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8"))

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        query = urllib.parse.parse_qs(parsed.query)

        if path == "/" or path == "/index.html":
            self._send_file(WEB_STATIC / "index.html")
            return
        if path == "/favicon.ico":
            self.send_response(HTTPStatus.NO_CONTENT)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if path.startswith("/static/"):
            rel = path[len("/static/"):]
            target = (WEB_STATIC / rel).resolve()
            if WEB_STATIC.resolve() in target.parents and target.is_file():
                self._send_file(target)
                return
            self._send_json({"ok": False, "error": "static asset not found"}, status=404)
            return

        if path == "/api/status":
            vsp_root = find_openvsp_root()
            self._send_json({
                "ok": True,
                "openvsp_root": vsp_root,
                "openvsp_version": openvsp_version() if vsp_root else "unavailable",
                "vspaero_available": bool(vsp_root),
                "python_version": sys.version.split()[0],
                "providers": UI_PROVIDERS,
                "presets": PROMPT_PRESETS,
                "runs": _list_all_runs(),
            })
            return

        if path == "/api/runs":
            self._send_json({"ok": True, "runs": _list_all_runs()})
            return

        if path == "/api/mcp-prompt":
            self._send_json({"ok": True, **_build_mcp_info()})
            return

        # /api/runs/<run_id>/stream
        m_stream = re.fullmatch(r"/api/runs/([A-Za-z0-9_-]+)/stream", path)
        if m_stream:
            self._handle_sse(m_stream.group(1))
            return

        # /api/runs/<run_id>/files/<rel>
        m_file = re.fullmatch(r"/api/runs/([A-Za-z0-9_-]+)/files/(.+)", path)
        if m_file:
            run_id = m_file.group(1)
            rel_path = urllib.parse.unquote(m_file.group(2))
            run_dir = _resolve_run_dir(run_id)
            if not run_dir:
                self._send_json({"ok": False, "error": "run not found"}, status=404)
                return
            target = (run_dir / rel_path).resolve()
            if run_dir.resolve() not in target.parents or not target.is_file():
                self._send_json({"ok": False, "error": "file not found"}, status=404)
                return
            as_download = query.get("download", ["0"])[0] == "1"
            self._send_file(target, as_download=as_download)
            return

        # /api/runs/<run_id>
        m_run = re.fullmatch(r"/api/runs/([A-Za-z0-9_-]+)", path)
        if m_run:
            run_id = m_run.group(1)
            run_dir = _resolve_run_dir(run_id)
            if not run_dir:
                self._send_json({"ok": False, "error": "run not found"}, status=404)
                return
            self._send_json({"ok": True, **_load_run_detail(run_id, run_dir)})
            return

        self._send_json({"ok": False, "error": "not found"}, status=404)

    def do_POST(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path == "/api/models":
            try:
                body = self._read_json_body()
            except Exception as exc:  # noqa: BLE001
                self._send_json({"ok": False, "error": str(exc)}, status=400)
                return
            provider = str(body.get("provider") or "deepseek")
            base_url = str(body.get("base_url") or "").strip()
            api_key = str(body.get("api_key") or "").strip()
            preset = next((p for p in UI_PROVIDERS if p["id"] == provider), UI_PROVIDERS[0])
            fallback = list(preset["builtin_models"])
            if not api_key or not base_url:
                self._send_json({
                    "ok": True,
                    "source": "builtin",
                    "models": fallback,
                    "message": "未填写 API Key，已加载内置模型清单（留空 Key 将自动使用离线规则设计模式）。",
                })
                return
            try:
                models = ai_providers.list_models(base_url, api_key, timeout=20.0)
                self._send_json({
                    "ok": True,
                    "source": "remote",
                    "models": models,
                    "message": f"成功获取 {len(models)} 个在线模型。",
                })
            except Exception as exc:  # noqa: BLE001
                self._send_json({
                    "ok": True,
                    "source": "builtin_fallback",
                    "models": fallback,
                    "message": f"在线获取失败，已回退内置清单（仍可手动填写模型 ID）: {exc}",
                })
            return

        if path == "/api/upload":
            try:
                body = self._read_json_body()
                name = _safe_filename(str(body.get("name") or "file.bin"))
                kind = str(body.get("kind") or "attachment")
                data_b64 = str(body.get("content_base64") or "")
                raw = base64.b64decode(data_b64, validate=True)
            except Exception as exc:  # noqa: BLE001
                self._send_json({"ok": False, "error": f"上传解析失败: {exc}"}, status=400)
                return
            WEB_UPLOADS_ROOT.mkdir(parents=True, exist_ok=True)
            prefix = uuid.uuid4().hex[:8]
            saved = WEB_UPLOADS_ROOT / f"{prefix}_{name}"
            saved.write_bytes(raw)
            self._send_json({
                "ok": True,
                "kind": kind,
                "name": name,
                "path": str(saved),
                "size_bytes": len(raw),
            })
            return

        if path == "/api/run":
            try:
                body = self._read_json_body()
            except Exception as exc:  # noqa: BLE001
                self._send_json({"ok": False, "error": str(exc)}, status=400)
                return
            self._start_run(body)
            return

        m_stop = re.fullmatch(r"/api/runs/([A-Za-z0-9_-]+)/stop", path)
        if m_stop:
            run_id = m_stop.group(1)
            with _JOBS_LOCK:
                job = _ACTIVE_JOBS.get(run_id)
            if job:
                job.stop()
                self._send_json({"ok": True, "stopped": True})
            else:
                self._send_json({"ok": False, "error": "任务未在运行"}, status=404)
            return

        self._send_json({"ok": False, "error": "not found"}, status=404)

    def _start_run(self, body: dict[str, Any]) -> None:
        task = str(body.get("task") or "design").lower()
        if task not in ("design", "modify", "ga"):
            task = "design"
        offline = bool(body.get("offline", True))
        provider = str(body.get("provider") or "deepseek")
        base_url = str(body.get("base_url") or "").strip().rstrip("/")
        model = str(body.get("model") or "deepseek-flash").strip()
        api_key = str(body.get("api_key") or "").strip()
        prompt = str(body.get("prompt") or "").strip()
        attachments = [p for p in (body.get("attachments") or []) if isinstance(p, str) and Path(p).is_file()]
        case_model = str(body.get("case_model") or "").strip()
        parent_model = str(body.get("parent_model") or "").strip()
        parent_result = str(body.get("parent_result") or "").strip()

        if len(prompt) < 4 and not attachments and not case_model and not parent_model:
            self._send_json({"ok": False, "error": "请填写自然语言设计需求，或上传文档 / .vsp3 案例。"}, status=400)
            return
        if len(prompt) < 4:
            prompt = "请根据上传的技术文档与 .vsp3 案例，提取技术参数、设计输入与设备选型，完成飞行器总体设计、修改或优化，并进行气动分析。"

        run_id = time.strftime("%Y%m%d_%H%M%S") + "_" + uuid.uuid4().hex[:4]
        run_dir = WEB_RUNS_ROOT / run_id
        run_dir.mkdir(parents=True, exist_ok=True)

        vsp_root = find_openvsp_root() or os.environ.get("OPENVSP_ROOT", "")
        job_cfg: dict[str, Any] = {
            "task": task,
            "provider": provider,
            "base_url": base_url,
            "api_key": "",
            "api_key_env": "OPENVSP_AI_API_KEY",
            "model": model,
            "prompt": prompt,
            "attachments": attachments,
            "output_dir": str(run_dir),
            "report_template": str(AI_ROOT / "templates" / "design_report_template.docx"),
            "mode": "offline" if (offline or not api_key) else "auto",
            "max_iterations": int(body.get("max_iterations") or 4),
            "ui": "openvsp-r2-web",
            "vsp": {"openvsp_root": vsp_root},
        }
        if task == "modify":
            job_cfg["modify"] = True
            if parent_model and Path(parent_model).is_file():
                job_cfg["parent_model"] = parent_model
                job_cfg["case_model"] = parent_model
            if parent_result and Path(parent_result).is_file():
                job_cfg["parent_result"] = parent_result
        elif case_model and Path(case_model).is_file():
            job_cfg["case_model"] = case_model

        if task == "ga":
            ga_in = body.get("ga") or {}
            job_cfg["ga"] = {
                "population": max(3, min(16, int(ga_in.get("population") or 5))),
                "generations": max(1, min(8, int(ga_in.get("generations") or 2))),
                "time_budget_s": max(60, min(600, int(ga_in.get("time_budget_s") or 240))),
                "objective": str(ga_in.get("objective") or "max_ld"),
                "max_evaluations": max(4, min(40, int(ga_in.get("max_evaluations") or 8))),
                "aoa_npts": 3,
                "wake_iters": 2,
            }
            seed = case_model if (case_model and Path(case_model).is_file()) else parent_model
            if seed and Path(seed).is_file():
                job_cfg["seed_model"] = seed

        cfg_path = run_dir / "ai_job.json"
        cfg_path.write_text(json.dumps(job_cfg, ensure_ascii=False, indent=2), encoding="utf-8")

        cmd = [sys.executable, "-u", str(AI_ROOT / "ai_design_agent.py"), "--config", str(cfg_path)]
        if offline or not api_key:
            cmd.append("--offline")
        if task == "ga":
            cmd.append("--ga")

        env = os.environ.copy()
        env["PYTHONIOENCODING"] = "utf-8"
        env["PYTHONUNBUFFERED"] = "1"
        if vsp_root:
            env["OPENVSP_ROOT"] = vsp_root
        if api_key and not offline:
            env["OPENVSP_AI_API_KEY"] = api_key
        else:
            env.pop("OPENVSP_AI_API_KEY", None)

        proc = subprocess.Popen(
            cmd,
            cwd=str(REPO_ROOT),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
        )
        job = ActiveJob(run_id, run_dir, proc)
        with _JOBS_LOCK:
            _ACTIVE_JOBS[run_id] = job
        self._send_json({
            "ok": True,
            "run_id": run_id,
            "mode": job_cfg["mode"],
            "task": task,
        })

    def _handle_sse(self, run_id: str) -> None:
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "keep-alive")
        self.end_headers()

        def write_event(event: str, payload: Any) -> bool:
            try:
                data = json.dumps(payload, ensure_ascii=False, default=str)
                msg = f"event: {event}\ndata: {data}\n\n".encode("utf-8")
                self.wfile.write(msg)
                self.wfile.flush()
                return True
            except OSError:
                return False

        with _JOBS_LOCK:
            job = _ACTIVE_JOBS.get(run_id)
        if job is None:
            run_dir = _resolve_run_dir(run_id)
            if run_dir:
                detail = _load_run_detail(run_id, run_dir)
                write_event("done", {"run_id": run_id, "returncode": 0, "detail": detail})
            else:
                write_event("error", {"message": "run not found"})
            return

        snapshot, q, done = job.subscribe()
        try:
            for line in snapshot:
                if not write_event("log", {"line": line}):
                    return
            if done:
                detail = _load_run_detail(run_id, job.run_dir)
                write_event("done", {"run_id": run_id, "returncode": job.returncode, "detail": detail})
                return
            while True:
                try:
                    event, data = q.get(timeout=15.0)
                except queue.Empty:
                    if not write_event("ping", {"t": time.time()}):
                        return
                    continue
                if event == "log":
                    if not write_event("log", {"line": data}):
                        return
                elif event == "done":
                    write_event("done", data)
                    return
        finally:
            job.unsubscribe(q)


def main() -> int:
    parser = argparse.ArgumentParser(description="OpenVSP AI R2 Web Workbench Server")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()

    WEB_RUNS_ROOT.mkdir(parents=True, exist_ok=True)
    WEB_UPLOADS_ROOT.mkdir(parents=True, exist_ok=True)

    server = ThreadingHTTPServer((args.host, args.port), WorkbenchHandler)
    print(f"[OpenVSP AI R2 Web] Serving on http://{args.host}:{args.port} (OPENVSP_ROOT={find_openvsp_root()})", flush=True)

    def _shutdown(_sig: int, _frame: Any) -> None:
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, _shutdown)
    signal.signal(signal.SIGINT, _shutdown)
    try:
        server.serve_forever()
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
