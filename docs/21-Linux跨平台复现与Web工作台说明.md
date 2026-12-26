# Linux 跨平台复现与 Web 工作台说明

本文档记录在 Ubuntu 24.04 + OpenVSP 3.51.3 (Python 3.12) 环境下的跨平台适配改动、端到端验证方法以及 Web 概念设计工作台的启动方式。

## 1. 跨平台适配内容

在保持原有 Windows 行为兼容的前提下，完成了以下改进：

- **`ai/ai_design/vsp_bridge.py`**：增加跨平台可执行文件探测（自动兼容 Linux `vspaero` 与 Windows `vspaero.exe`）及 `/opt/OpenVSP`、`~/OpenVSP-3.51.3/opt/OpenVSP` 默认安装路径。
- **`ai/ai_design/airfoils.py`**：修复无 Profili 本地缓存时内置 NACA 翼型库缺项问题，补充标准 NACA 230xx 五位翼型生成公式，并修正尾缘 `x` 坐标数值钳位至 `[0.0, 1.0]`。
- **`ai/ai_design/report.py`**：为 Matplotlib 图表增加 `WenQuanYi Zen Hei` / `Noto Serif CJK SC` 中文字体回退。
- **`mcp/openvsp_mcp_server.py`、`mcp/install_mcp.py`、`mcp/tests/test_install_mcp.py`**：适配 Linux `vsp` / `vspaero` 可执行文件探测与默认路径。
- **`web/`**：新增无外部依赖的跨平台 Web 概念设计工作台（Python 标准库 `ThreadingHTTPServer` + SSE 实时日志流 + WebGL 三维 STL 视口 + VSPAERO 气动曲线绘制 + DeepSeek/GLM/Kimi/OpenAI 兼容接口 + Word 报告下载 + MCP 配置弹窗）。

## 2. 快速启动（Linux）

```bash
# 1. 安装 Python 依赖
python3 -m pip install -r ai/requirements.txt

# 2. 指定 OpenVSP 3.51.3 根目录（包含 vspaero 与 python/openvsp）
export OPENVSP_ROOT=/opt/OpenVSP

# 3. 命令行离线端到端运行
python3 ai/ai_design_agent.py --offline --config examples/offline_config.json

# 4. 启动交互式 Web 工作台（默认监听 127.0.0.1:8765）
python3 web/server.py --host 127.0.0.1 --port 8765
```

## 3. MCP 服务器自检与测试

```bash
OPENVSP_ROOT=/opt/OpenVSP python3 mcp/openvsp_mcp_server.py --status
OPENVSP_ROOT=/opt/OpenVSP python3 mcp/tests/test_stdio.py --full
```
