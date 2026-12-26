/* OpenVSP AI R2 Web Workbench Client
 * - Zero external dependencies
 * - Real WebGL STL 3D viewer (binary + ASCII STL) with Canvas 2D fallback
 * - Real-time SSE log streaming & interactive VSPAERO polar plots
 */
(function () {
  "use strict";

  const state = {
    providers: [],
    presets: [],
    runs: [],
    activeRunId: null,
    activeDetail: null,
    activeJobId: null,
    eventSource: null,
    uploadedDocs: [], // {name, path, size_bytes}
    uploadedCase: null, // {name, path, size_bytes}
    wireframe: false,
  };

  const $ = (id) => document.getElementById(id);

  // -------------------------------------------------------------------------
  // STL Parser (Binary + ASCII)
  // -------------------------------------------------------------------------
  function parseSTL(buffer) {
    const view = new DataView(buffer);
    const bytes = new Uint8Array(buffer);
    let isBinary = false;
    if (buffer.byteLength >= 84) {
      const triCount = view.getUint32(80, true);
      if (84 + triCount * 50 === buffer.byteLength) {
        isBinary = true;
      }
    }
    if (isBinary) {
      return parseBinarySTL(view);
    }
    const text = new TextDecoder("utf-8").decode(bytes);
    if (text.includes("facet normal")) {
      return parseAsciiSTL(text);
    }
    return parseBinarySTL(view);
  }

  function parseBinarySTL(view) {
    const triCount = view.getUint32(80, true);
    const positions = new Float32Array(triCount * 9);
    const normals = new Float32Array(triCount * 9);
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;

    let offset = 84;
    for (let i = 0; i < triCount; i++) {
      let nx = view.getFloat32(offset, true);
      let ny = view.getFloat32(offset + 4, true);
      let nz = view.getFloat32(offset + 8, true);
      offset += 12;

      const base = i * 9;
      for (let v = 0; v < 3; v++) {
        const x = view.getFloat32(offset, true);
        const y = view.getFloat32(offset + 4, true);
        const z = view.getFloat32(offset + 8, true);
        offset += 12;
        positions[base + v * 3] = x;
        positions[base + v * 3 + 1] = y;
        positions[base + v * 3 + 2] = z;
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
        if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
      }
      offset += 2;

      // Recompute geometric normal if file normal is zero
      if (nx * nx + ny * ny + nz * nz < 1e-10) {
        const ax = positions[base + 3] - positions[base];
        const ay = positions[base + 4] - positions[base + 1];
        const az = positions[base + 5] - positions[base + 2];
        const bx = positions[base + 6] - positions[base];
        const by = positions[base + 7] - positions[base + 1];
        const bz = positions[base + 8] - positions[base + 2];
        nx = ay * bz - az * by;
        ny = az * bx - ax * bz;
        nz = ax * by - ay * bx;
        const len = Math.hypot(nx, ny, nz) || 1;
        nx /= len; ny /= len; nz /= len;
      }
      for (let v = 0; v < 3; v++) {
        normals[base + v * 3] = nx;
        normals[base + v * 3 + 1] = ny;
        normals[base + v * 3 + 2] = nz;
      }
    }
    return {
      positions,
      normals,
      triCount,
      bounds: { minX, minY, minZ, maxX, maxY, maxZ },
    };
  }

  function parseAsciiSTL(text) {
    const pos = [];
    const norm = [];
    const lines = text.split(/\r?\n/);
    let curN = [0, 0, 1];
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (const raw of lines) {
      const line = raw.trim();
      if (line.startsWith("facet normal")) {
        const parts = line.split(/\s+/);
        curN = [parseFloat(parts[2]) || 0, parseFloat(parts[3]) || 0, parseFloat(parts[4]) || 1];
      } else if (line.startsWith("vertex")) {
        const parts = line.split(/\s+/);
        const x = parseFloat(parts[1]) || 0;
        const y = parseFloat(parts[2]) || 0;
        const z = parseFloat(parts[3]) || 0;
        pos.push(x, y, z);
        norm.push(curN[0], curN[1], curN[2]);
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
        if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
      }
    }
    return {
      positions: new Float32Array(pos),
      normals: new Float32Array(norm),
      triCount: Math.floor(pos.length / 9),
      bounds: { minX, minY, minZ, maxX, maxY, maxZ },
    };
  }

  // -------------------------------------------------------------------------
  // Lightweight Hardware WebGL STL Renderer (with Canvas 2D Software Fallback)
  // -------------------------------------------------------------------------
  class STLViewer {
    constructor(canvas) {
      this.canvas = canvas;
      this.mesh = null;
      this.yaw = -0.72;
      this.pitch = 0.42;
      this.zoom = 1.0;
      this.wireframe = false;
      this.dragging = false;
      this.lastX = 0;
      this.lastY = 0;
      this.gl = null;
      this.ctx2d = null;
      this._initGL();
      this._bindEvents();
    }

    _initGL() {
      const gl = this.canvas.getContext("webgl", { antialias: true, preserveDrawingBuffer: true });
      if (!gl) {
        this.ctx2d = this.canvas.getContext("2d");
        return;
      }
      this.gl = gl;

      const vsSrc = `
        attribute vec3 aPos;
        attribute vec3 aNorm;
        uniform mat4 uMVP;
        uniform mat3 uNormalMat;
        varying vec3 vNorm;
        varying vec3 vPos;
        void main() {
          vNorm = normalize(uNormalMat * aNorm);
          vec4 p = uMVP * vec4(aPos, 1.0);
          vPos = p.xyz;
          gl_Position = p;
        }
      `;
      const fsSrc = `
        precision mediump float;
        varying vec3 vNorm;
        uniform vec3 uColor;
        uniform float uWire;
        void main() {
          if (uWire > 0.5) {
            gl_FragColor = vec4(0.08, 0.32, 0.58, 0.85);
            return;
          }
          vec3 n = normalize(vNorm);
          if (!gl_FrontFacing) n = -n;
          vec3 l1 = normalize(vec3(0.55, 0.65, 0.90));
          vec3 l2 = normalize(vec3(-0.70, -0.35, 0.45));
          float diff1 = max(dot(n, l1), 0.0);
          float diff2 = max(dot(n, l2), 0.0) * 0.35;
          vec3 halfVec = normalize(l1 + vec3(0.0, 0.0, 1.0));
          float spec = pow(max(dot(n, halfVec), 0.0), 28.0) * 0.25;
          vec3 col = uColor * (0.34 + 0.62 * diff1 + diff2) + vec3(spec);
          gl_FragColor = vec4(col, 1.0);
        }
      `;
      const compile = (type, src) => {
        const sh = gl.createShader(type);
        gl.shaderSource(sh, src);
        gl.compileShader(sh);
        return sh;
      };
      const prog = gl.createProgram();
      gl.attachShader(prog, compile(gl.VERTEX_SHADER, vsSrc));
      gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, fsSrc));
      gl.linkProgram(prog);
      this.prog = prog;
      this.aPos = gl.getAttribLocation(prog, "aPos");
      this.aNorm = gl.getAttribLocation(prog, "aNorm");
      this.uMVP = gl.getUniformLocation(prog, "uMVP");
      this.uNormalMat = gl.getUniformLocation(prog, "uNormalMat");
      this.uColor = gl.getUniformLocation(prog, "uColor");
      this.uWire = gl.getUniformLocation(prog, "uWire");
      this.posBuf = gl.createBuffer();
      this.normBuf = gl.createBuffer();
      this.wireBuf = gl.createBuffer();
    }

    _bindEvents() {
      const c = this.canvas;
      c.addEventListener("pointerdown", (e) => {
        this.dragging = true;
        this.lastX = e.clientX;
        this.lastY = e.clientY;
        c.setPointerCapture(e.pointerId);
      });
      c.addEventListener("pointermove", (e) => {
        if (!this.dragging) return;
        const dx = e.clientX - this.lastX;
        const dy = e.clientY - this.lastY;
        this.lastX = e.clientX;
        this.lastY = e.clientY;
        this.yaw += dx * 0.008;
        this.pitch = Math.max(-1.48, Math.min(1.48, this.pitch + dy * 0.008));
        this.render();
      });
      c.addEventListener("pointerup", () => { this.dragging = false; });
      c.addEventListener("wheel", (e) => {
        e.preventDefault();
        const factor = e.deltaY > 0 ? 0.91 : 1.1;
        this.zoom = Math.max(0.35, Math.min(4.0, this.zoom * factor));
        this.render();
      }, { passive: false });
      window.addEventListener("resize", () => this.render());
    }

    setView(mode) {
      if (mode === "iso") { this.yaw = -0.72; this.pitch = 0.42; this.zoom = 1.0; }
      else if (mode === "top") { this.yaw = 0.0; this.pitch = 1.54; this.zoom = 1.05; }
      else if (mode === "side") { this.yaw = -Math.PI / 2; this.pitch = 0.02; this.zoom = 1.05; }
      else if (mode === "front") { this.yaw = Math.PI; this.pitch = 0.04; this.zoom = 1.05; }
      this.render();
    }

    setMesh(mesh) {
      this.mesh = mesh;
      const b = mesh.bounds;
      const cx = (b.minX + b.maxX) * 0.5;
      const cy = (b.minY + b.maxY) * 0.5;
      const cz = (b.minZ + b.maxZ) * 0.5;
      const span = Math.max(b.maxX - b.minX, b.maxY - b.minY, b.maxZ - b.minZ, 1e-4);
      const scale = 1.65 / span;

      // Normalize to centered aircraft coords (OpenVSP: X nose->tail, Y starboard, Z up)
      // Map to viewer: X_view = Y (span), Y_view = Z (up), Z_view = X (nose->tail)
      const count = mesh.positions.length / 3;
      const normPos = new Float32Array(mesh.positions.length);
      const normNrm = new Float32Array(mesh.normals.length);
      for (let i = 0; i < count; i++) {
        const ox = (mesh.positions[i * 3] - cx) * scale;
        const oy = (mesh.positions[i * 3 + 1] - cy) * scale;
        const oz = (mesh.positions[i * 3 + 2] - cz) * scale;
        normPos[i * 3] = oy;
        normPos[i * 3 + 1] = oz;
        normPos[i * 3 + 2] = ox;

        const nx = mesh.normals[i * 3];
        const ny = mesh.normals[i * 3 + 1];
        const nz = mesh.normals[i * 3 + 2];
        normNrm[i * 3] = ny;
        normNrm[i * 3 + 1] = nz;
        normNrm[i * 3 + 2] = nx;
      }
      this.normPos = normPos;
      this.normNrm = normNrm;
      this.vertexCount = count;

      if (this.gl) {
        const gl = this.gl;
        gl.bindBuffer(gl.ARRAY_BUFFER, this.posBuf);
        gl.bufferData(gl.ARRAY_BUFFER, normPos, gl.STATIC_DRAW);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.normBuf);
        gl.bufferData(gl.ARRAY_BUFFER, normNrm, gl.STATIC_DRAW);

        // Subsampled wireframe edges (fast even on 30k+ triangles)
        const stride = Math.max(1, Math.floor(mesh.triCount / 6000));
        const wire = [];
        for (let t = 0; t < mesh.triCount; t += stride) {
          const base = t * 9;
          const ax = normPos[base], ay = normPos[base + 1], az = normPos[base + 2];
          const bx = normPos[base + 3], by = normPos[base + 4], bz = normPos[base + 5];
          const cx0 = normPos[base + 6], cy0 = normPos[base + 7], cz0 = normPos[base + 8];
          wire.push(ax, ay, az, bx, by, bz, bx, by, bz, cx0, cy0, cz0, cx0, cy0, cz0, ax, ay, az);
        }
        this.wireCount = wire.length / 3;
        gl.bindBuffer(gl.ARRAY_BUFFER, this.wireBuf);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(wire), gl.STATIC_DRAW);
      }
      this.render();
    }

    _resizeCanvas() {
      const rect = this.canvas.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.max(300, Math.round(rect.width * dpr));
      const h = Math.max(200, Math.round(rect.height * dpr));
      if (this.canvas.width !== w || this.canvas.height !== h) {
        this.canvas.width = w;
        this.canvas.height = h;
      }
    }

    render() {
      this._resizeCanvas();
      if (!this.mesh) return;
      if (this.gl) {
        this._renderGL();
      } else if (this.ctx2d) {
        this._render2D();
      }
    }

    _renderGL() {
      const gl = this.gl;
      const w = this.canvas.width;
      const h = this.canvas.height;
      gl.viewport(0, 0, w, h);
      gl.clearColor(0.945, 0.962, 0.982, 1.0);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.enable(gl.DEPTH_TEST);

      const cy = Math.cos(this.yaw), sy = Math.sin(this.yaw);
      const cp = Math.cos(this.pitch), sp = Math.sin(this.pitch);
      // Rotation matrix R = Rx(pitch) * Ry(yaw)
      const r00 = cy,       r01 = 0,  r02 = sy;
      const r10 = sp * sy,  r11 = cp, r12 = -sp * cy;
      const r20 = -cp * sy, r21 = sp, r22 = cp * cy;

      const aspect = w / h;
      const fov = 36 * Math.PI / 180;
      const f = 1.0 / Math.tan(fov * 0.5);
      const near = 0.1, far = 40.0;
      const dist = 3.25 / this.zoom;

      // Column-major MVP = Persp * Translate(0, 0, -dist) * R
      const a = f / aspect;
      const b = f;
      const c = (far + near) / (near - far);
      const d = (2 * far * near) / (near - far);

      const mvp = new Float32Array([
        a * r00,  b * r10,  c * r20,            -r20,
        a * r01,  b * r11,  c * r21,            -r21,
        a * r02,  b * r12,  c * r22,            -r22,
        0,        0,        c * (-dist) + d,     dist,
      ]);
      const normalMat = new Float32Array([
        r00, r10, r20,
        r01, r11, r21,
        r02, r12, r22,
      ]);

      gl.useProgram(this.prog);
      gl.uniformMatrix4fv(this.uMVP, false, mvp);
      gl.uniformMatrix3fv(this.uNormalMat, false, normalMat);

      if (!this.wireframe) {
        gl.uniform3f(this.uColor, 0.16, 0.45, 0.78);
        gl.uniform1f(this.uWire, 0.0);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.posBuf);
        gl.enableVertexAttribArray(this.aPos);
        gl.vertexAttribPointer(this.aPos, 3, gl.FLOAT, false, 0, 0);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.normBuf);
        gl.enableVertexAttribArray(this.aNorm);
        gl.vertexAttribPointer(this.aNorm, 3, gl.FLOAT, false, 0, 0);
        gl.drawArrays(gl.TRIANGLES, 0, this.vertexCount);
      } else {
        gl.uniform1f(this.uWire, 1.0);
        gl.disableVertexAttribArray(this.aNorm);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.wireBuf);
        gl.enableVertexAttribArray(this.aPos);
        gl.vertexAttribPointer(this.aPos, 3, gl.FLOAT, false, 0, 0);
        gl.drawArrays(gl.LINES, 0, this.wireCount);
      }
    }

    _render2D() {
      const ctx = this.ctx2d;
      const w = this.canvas.width, h = this.canvas.height;
      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = "#f2f6fa";
      ctx.fillRect(0, 0, w, h);
      const cy = Math.cos(this.yaw), sy = Math.sin(this.yaw);
      const cp = Math.cos(this.pitch), sp = Math.sin(this.pitch);
      const scale = Math.min(w, h) * 0.42 * this.zoom;
      const pos = this.normPos;
      const stride = Math.max(1, Math.floor(this.mesh.triCount / 2500));
      ctx.strokeStyle = "rgba(11, 92, 173, 0.55)";
      ctx.lineWidth = 0.8;
      ctx.beginPath();
      for (let t = 0; t < this.mesh.triCount; t += stride) {
        const base = t * 9;
        for (let e = 0; e < 3; e++) {
          const x = pos[base + e * 3], y = pos[base + e * 3 + 1], z = pos[base + e * 3 + 2];
          const x1 = cy * x + sy * z;
          const z1 = -sy * x + cy * z;
          const y2 = cp * y - sp * z1;
          const sx = w * 0.5 + x1 * scale;
          const sy2 = h * 0.5 - y2 * scale;
          if (e === 0) ctx.moveTo(sx, sy2);
          else ctx.lineTo(sx, sy2);
        }
        ctx.closePath();
      }
      ctx.stroke();
    }
  }

  let viewer = null;

  // -------------------------------------------------------------------------
  // Clean Aerodynamic Line Plotter (Canvas 2D)
  // -------------------------------------------------------------------------
  function drawLineChart(canvasId, xs, ys, opts) {
    const canvas = $(canvasId);
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = 380, h = 220;
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, w, h);

    const pts = [];
    for (let i = 0; i < Math.min(xs.length, ys.length); i++) {
      if (Number.isFinite(xs[i]) && Number.isFinite(ys[i])) {
        pts.push([xs[i], ys[i]]);
      }
    }
    if (pts.length < 2) {
      ctx.fillStyle = "#6c7f94";
      ctx.font = "12px sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("暂无极曲线数据", w / 2, h / 2);
      return;
    }

    const pad = { left: 48, right: 16, top: 14, bottom: 34 };
    const pw = w - pad.left - pad.right;
    const ph = h - pad.top - pad.bottom;

    let minX = Math.min(...pts.map((p) => p[0]));
    let maxX = Math.max(...pts.map((p) => p[0]));
    let minY = Math.min(...pts.map((p) => p[1]));
    let maxY = Math.max(...pts.map((p) => p[1]));
    if (maxX - minX < 1e-6) { minX -= 1; maxX += 1; }
    if (maxY - minY < 1e-6) { minY -= 1; maxY += 1; }
    const padY = (maxY - minY) * 0.1;
    minY -= padY; maxY += padY;

    const sx = (v) => pad.left + ((v - minX) / (maxX - minX)) * pw;
    const sy = (v) => pad.top + ph - ((v - minY) / (maxY - minY)) * ph;

    // Gridlines
    ctx.strokeStyle = "#e6edf4";
    ctx.lineWidth = 1;
    ctx.fillStyle = "#5c7085";
    ctx.font = "10.5px monospace";
    for (let i = 0; i <= 4; i++) {
      const frac = i / 4;
      const yVal = minY + frac * (maxY - minY);
      const py = sy(yVal);
      ctx.beginPath(); ctx.moveTo(pad.left, py); ctx.lineTo(pad.left + pw, py); ctx.stroke();
      ctx.textAlign = "right";
      ctx.fillText(yVal.toFixed(opts.yDecimals ?? 2), pad.left - 6, py + 3);

      const xVal = minX + frac * (maxX - minX);
      const px = sx(xVal);
      ctx.beginPath(); ctx.moveTo(px, pad.top); ctx.lineTo(px, pad.top + ph); ctx.stroke();
      ctx.textAlign = "center";
      ctx.fillText(xVal.toFixed(opts.xDecimals ?? 1), px, pad.top + ph + 14);
    }

    // Axes
    ctx.strokeStyle = "#a9bacd";
    ctx.beginPath();
    ctx.moveTo(pad.left, pad.top);
    ctx.lineTo(pad.left, pad.top + ph);
    ctx.lineTo(pad.left + pw, pad.top + ph);
    ctx.stroke();

    // Axis labels
    ctx.fillStyle = "#43576d";
    ctx.font = "11px sans-serif";
    ctx.textAlign = "center";
    ctx.fillText(opts.xLabel, pad.left + pw / 2, h - 5);

    // Line & points
    ctx.strokeStyle = opts.color || "#0b5cad";
    ctx.lineWidth = 2;
    ctx.beginPath();
    pts.forEach((p, idx) => {
      const px = sx(p[0]), py = sy(p[1]);
      if (idx === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
    ctx.stroke();

    ctx.fillStyle = opts.color || "#0b5cad";
    for (const p of pts) {
      ctx.beginPath();
      ctx.arc(sx(p[0]), sy(p[1]), 3, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // -------------------------------------------------------------------------
  // UI Rendering Helpers
  // -------------------------------------------------------------------------
  function appendLog(line) {
    const el = $("logConsole");
    const div = document.createElement("div");
    div.className = "log-line";
    if (line.includes("[plan]")) div.classList.add("tag-plan");
    else if (line.includes("[tool]")) div.classList.add("tag-tool");
    else if (line.includes("[warn]")) div.classList.add("tag-warn");
    else if (line.includes("[error]")) div.classList.add("tag-error");
    else div.classList.add("tag-status");
    div.textContent = line;
    el.appendChild(div);
    el.scrollTop = el.scrollHeight;
  }

  function setStatus(text, kind) {
    const bar = $("runStatusBar");
    bar.textContent = text;
    bar.className = "run-status-bar" + (kind ? " " + kind : "");
  }

  function fmt(v, digits = 2, suffix = "") {
    if (v === null || v === undefined || Number.isNaN(Number(v))) return "—";
    return Number(v).toFixed(digits) + suffix;
  }

  function fmtSize(bytes) {
    if (bytes < 1024) return bytes + " B";
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
    return (bytes / (1024 * 1024)).toFixed(2) + " MB";
  }

  function renderRunDetail(detail) {
    state.activeDetail = detail;
    state.activeRunId = detail.run_id;
    const res = detail.result || {};
    const metrics = res.metrics || {};
    const geom = metrics.geometry || {};
    const sizing = geom.sizing || {};
    const aero = metrics.aero || {};
    const stab = metrics.stability || {};
    const design = metrics.design || {};
    const criteria = metrics.design_criteria || metrics.criteria || {};
    const decision = metrics.design_decision || {};
    const best = res.best || {};

    $("activeRunTitle").textContent = detail.title || detail.run_id;
    const cfgLabel = {
      conventional: "常规布局",
      flying_wing: "飞翼布局",
      canard: "鸭翼布局",
      tandem: "串列翼布局",
      vtail: "V 尾布局",
    }[design.configuration || geom.configuration] || (design.configuration || "固定翼");
    $("activeRunMeta").textContent =
      `${cfgLabel} · 任务=${(res.task || "design").toUpperCase()} · 模式=${res.mode || "offline"} · 耗时=${fmt(res.elapsed_s, 1, "s")}`;

    // Key metrics
    $("mArea").textContent = fmt(sizing.area_m2 ?? best.area_m2, 3, " m²");
    $("mSpan").textContent = fmt(sizing.span_m ?? best.span_m, 2, " m");
    $("mClmax").textContent = fmt(aero.cl_max ?? best.clmax, 3);
    $("mLdmax").textContent = fmt(aero.ld_max ?? best.cruise_ld, 2);
    const sm = stab.static_margin !== undefined && stab.static_margin !== null ? stab.static_margin : best.sm;
    $("mSm").textContent = sm !== undefined && sm !== null ? fmt(Number(sm) * 100, 1, "%") : "—";

    const critEl = $("mCriteria");
    const overall = criteria.overall || (res.ok ? "pass" : "fail");
    const cSum = criteria.summary || {};
    critEl.className = "metric-value status-" + (overall === "pass" ? "pass" : overall === "warn" ? "warn" : "fail");
    critEl.textContent = cSum.total ? `${overall.toUpperCase()} (${cSum.pass}/${cSum.total})` : overall.toUpperCase();

    // Load 3D STL
    if (detail.stl_url) {
      $("viewportEmpty").hidden = true;
      $("meshStats").textContent = "正在加载三维 STL 网格...";
      fetch(detail.stl_url)
        .then((r) => r.arrayBuffer())
        .then((buf) => {
          const mesh = parseSTL(buf);
          viewer.setMesh(mesh);
          const b = mesh.bounds;
          const dx = (b.maxX - b.minX) * 0.3048;
          const dy = (b.maxY - b.minY) * 0.3048;
          const dz = (b.maxZ - b.minZ) * 0.3048;
          $("meshStats").textContent =
            `三角面: ${mesh.triCount.toLocaleString()} · 拖拽旋转 / 滚轮缩放 · 包络: L=${dx.toFixed(2)}m B=${dy.toFixed(2)}m H=${dz.toFixed(2)}m`;
        })
        .catch(() => {
          $("meshStats").textContent = "STL 加载失败";
        });
    } else {
      $("viewportEmpty").hidden = false;
      $("meshStats").textContent = "当前方案未导出 STL 网格";
    }

    // Charts from polar.rows
    const rows = (metrics.polar && metrics.polar.rows) || [];
    const alphas = rows.map((r) => Number(r.AoA ?? r.alpha_deg ?? r.Alpha));
    const cls = rows.map((r) => Number(r.CLtot ?? r.CL ?? r.cl));
    const cds = rows.map((r) => Number(r.CDtot ?? r.CD ?? r.cd));
    const lds = cls.map((c, i) => (cds[i] > 1e-6 ? c / cds[i] : NaN));

    drawLineChart("chartClAlpha", alphas, cls, { xLabel: "迎角 α (°)", color: "#0b5cad", xDecimals: 0, yDecimals: 2 });
    drawLineChart("chartLdAlpha", alphas, lds, { xLabel: "迎角 α (°)", color: "#c22d44", xDecimals: 0, yDecimals: 1 });
    drawLineChart("chartPolar", cds, cls, { xLabel: "阻力系数 CD", color: "#0c7a52", xDecimals: 3, yDecimals: 2 });

    // Matplotlib generated figures
    const figBox = $("reportFigures");
    figBox.innerHTML = "";
    for (const url of detail.figure_urls || []) {
      const img = document.createElement("img");
      img.src = url;
      img.alt = "VSPAERO 分析图";
      img.loading = "lazy";
      figBox.appendChild(img);
    }

    // Geometry table
    renderGeometryTable(geom, design, res);

    // Criteria & Stability panel
    renderCriteriaPanel(stab, criteria, decision, metrics.design_advisories || []);

    // Deliverables & Files
    renderArtifacts(detail);

    // Populate log tail if no active streaming job
    if (!state.activeJobId && Array.isArray(res.log_tail) && res.log_tail.length) {
      $("logConsole").innerHTML = "";
      for (const line of res.log_tail) appendLog(line);
    }
  }

  function renderGeometryTable(geom, design, res) {
    const wrap = $("geometryTableWrap");
    const rows = [];
    const sizing = geom.sizing || {};
    const wing = geom.wing || {};
    const fuse = geom.fuselage || {};
    const htail = geom.htail || {};
    const vtail = geom.vtail || {};
    const vtailConv = geom.vtail_conventional || {};

    if (sizing.area_m2 || wing.span_m) {
      rows.push(["主翼 MainWing",
        `翼展 ${fmt(wing.span_m ?? sizing.span_m, 3, " m")} · 面积 ${fmt(sizing.area_m2 ?? wing.full_area_m2, 3, " m²")} · 展弦比 ${fmt(sizing.aspect_ratio ?? wing.full_aspect_ratio, 2)}`,
        `根弦 ${fmt(wing.root_chord_m, 3, " m")} / 梢弦 ${fmt(wing.tip_chord_m, 3, " m")} · 后掠 ${fmt(wing.sweep_deg, 1, "°")} · 翼型 ${wing.airfoil || design.airfoil || "NACA"}`]);
    }
    if (fuse.length_m) {
      const diam = fuse.max_diameter_m ?? fuse.diameter_m;
      rows.push(["机身 Fuselage",
        `长度 ${fmt(fuse.length_m, 3, " m")} · 最大直径 ${fmt(diam, 3, " m")}`,
        `长细比 ${fmt(fuse.length_diameter_ratio ?? (fuse.length_m / Math.max(diam || 0.1, 0.05)), 2)} · ${fuse.style_label || fuse.style || "十截面圆筒机身"}`]);
    }
    if (vtail.panel_span_m || vtail.span_m) {
      const panelArea = vtail.panel_span_m && vtail.root_chord_m && vtail.tip_chord_m
        ? vtail.panel_span_m * (vtail.root_chord_m + vtail.tip_chord_m)
        : vtail.area_m2;
      rows.push(["V 尾 VTail",
        `单侧展长 ${fmt(vtail.panel_span_m ?? vtail.span_m, 3, " m")} · 总面积 ${fmt(panelArea, 3, " m²")}`,
        `X_le=${fmt(vtail.x_le_m, 3, " m")} · 上反角 ${fmt(vtail.dihedral_deg, 1, "°")} · 后掠 ${fmt(vtail.sweep_deg, 1, "°")} · 翼型 ${vtail.airfoil || "NACA0012"}`]);
    }
    if (htail.span_m || htail.full_area_m2 || htail.area_m2) {
      const hArea = htail.full_area_m2 ?? htail.area_m2;
      const hLabel = htail.name === "Canard" ? "鸭翼 Canard" : htail.name === "RearWing" ? "后翼 RearWing" : `水平尾翼 ${htail.name || "HTail"}`;
      rows.push([hLabel,
        `展长 ${fmt(htail.span_m, 3, " m")} · 面积 ${fmt(hArea, 3, " m²")}`,
        `X_le=${fmt(htail.x_le_m, 3, " m")} · 根/梢弦 ${fmt(htail.root_chord_m, 3)}/${fmt(htail.tip_chord_m, 3, " m")} · 后掠 ${fmt(htail.sweep_deg, 1, "°")} · 翼型 ${htail.airfoil || "NACA0012"}`]);
    }
    if (vtailConv.span_m || vtailConv.area_m2) {
      rows.push([`垂直尾翼 ${vtailConv.name || "VTail"}`,
        `高度 ${fmt(vtailConv.span_m, 3, " m")} · 面积 ${fmt(vtailConv.area_m2, 3, " m²")}`,
        `X_le=${fmt(vtailConv.x_le_m, 3, " m")} · 后掠 ${fmt(vtailConv.sweep_deg, 1, "°")} · 尾容量 Vv=${fmt(vtailConv.volume_coeff, 3)} · 翼型 ${vtailConv.airfoil || "NACA0012"}`]);
    }
    if (res.task === "ga" && res.best) {
      rows.push(["GA 寻优对比",
        `基线巡航 L/D = ${fmt(res.baseline && res.baseline.cruise_ld, 2)} → 最优 L/D = ${fmt(res.best.cruise_ld, 2)}`,
        `提升 ${fmt((res.improvement_ratio || 0) * 100, 2, "%")} · 评估次数 ${res.evaluation_count || 0}`]);
    }

    if (!rows.length) {
      wrap.innerHTML = `<p class="empty-note">暂无结构化几何参数。</p>`;
      return;
    }
    let html = `<table class="data-table"><thead><tr><th>部件</th><th>关键尺寸</th><th>气动与安装参数</th></tr></thead><tbody>`;
    for (const [part, dim, extra] of rows) {
      html += `<tr><td><strong>${escHtml(part)}</strong></td><td class="mono">${escHtml(dim)}</td><td>${escHtml(extra)}</td></tr>`;
    }
    html += `</tbody></table>`;
    wrap.innerHTML = html;
  }

  function renderCriteriaPanel(stab, criteria, decision, advisories) {
    const panel = $("criteriaPanel");
    const deriv = stab.derivatives || {};
    const cma = stab.cma_per_rad ?? deriv.cm_alpha_per_rad;
    const cnb = stab.cnb_per_rad ?? deriv.cn_beta_per_rad;
    const cla = deriv.cl_alpha_per_rad;
    const stabHtml = `
      <div class="contract-box">
        <span><strong>静稳定裕度 SM:</strong> ${stab.static_margin != null ? fmt(stab.static_margin * 100, 2, "% MAC") : "—"}</span>
        <span><strong>焦点 X_np:</strong> ${fmt(stab.neutral_point_m, 3, " m")}</span>
        <span><strong>重心 X_cg:</strong> ${fmt(stab.xcg_m, 3, " m")}</span>
        <span><strong>CL_α:</strong> ${fmt(cla, 3, " /rad")}</span>
        <span><strong>Cm_α:</strong> ${fmt(cma, 3, " /rad")}</span>
        <span><strong>Cn_β:</strong> ${fmt(cnb, 3, " /rad")}</span>
        <span><strong>稳定结论:</strong> <span class="badge ${stab.stable ? "badge-pass" : "badge-warn"}">${stab.stable ? "静稳定" : "需关注"}</span></span>
        ${decision.evidence_status ? `<span><strong>证据契约:</strong> <span class="badge badge-info">${escHtml(decision.evidence_status)} / ${escHtml(decision.recommendation_status || "analysis_only")}</span></span>` : ""}
      </div>`;

    const allRows = [];
    for (const group of ["wing", "tail", "stability", "control"]) {
      const sec = criteria[group];
      if (sec && Array.isArray(sec.rows)) {
        for (const r of sec.rows) {
          allRows.push({
            status: r[4] ? "warn" : "pass",
            name: r[0],
            value: `${r[1] ?? ""}${r[2] && r[2] !== "—" ? " " + r[2] : ""}`,
            ref: r[3] || "—",
            note: r[4] || "",
          });
        }
      }
    }
    if (Array.isArray(advisories)) {
      for (const adv of advisories) {
        if (typeof adv === "string") {
          allRows.push({ status: "warn", name: "设计提示", value: "—", ref: "经验建议", note: adv });
        } else if (adv && typeof adv === "object") {
          allRows.push({
            status: String(adv.level || adv.status || "warn").toLowerCase(),
            name: adv.title || adv.name || adv.code || "设计提示",
            value: adv.value != null ? String(adv.value) : "—",
            ref: adv.target || "经验建议",
            note: adv.message || adv.reason || "",
          });
        }
      }
    }

    if (!allRows.length) {
      panel.innerHTML = stabHtml + `<p class="empty-note">当前结果无逐条经验准则清单。</p>`;
      return;
    }
    let tbl = `<div class="table-wrap"><table class="data-table"><thead><tr><th>状态</th><th>校核项</th><th>计算值</th><th>参考准则 / 备注</th></tr></thead><tbody>`;
    for (const item of allRows.slice(0, 32)) {
      const st = item.status === "pass" ? "pass" : item.status === "fail" ? "fail" : "warn";
      const cls = st === "pass" ? "badge-pass" : st === "warn" ? "badge-warn" : "badge-fail";
      const extra = [item.ref, item.note].filter((x) => x && x !== "—").join(" · ");
      tbl += `<tr><td><span class="badge ${cls}">${st.toUpperCase()}</span></td><td>${escHtml(item.name)}</td><td class="mono">${escHtml(item.value)}</td><td>${escHtml(extra || "—")}</td></tr>`;
    }
    tbl += `</tbody></table></div>`;
    panel.innerHTML = stabHtml + tbl;
  }

  function renderArtifacts(detail) {
    const bar = $("deliverablesBar");
    bar.innerHTML = "";
    const addLink = (label, url, primary) => {
      if (!url) return;
      const a = document.createElement("a");
      a.href = url + "?download=1";
      a.className = "btn " + (primary ? "btn-primary" : "btn-secondary");
      a.textContent = label;
      a.download = "";
      bar.appendChild(a);
    };
    addLink("下载中文 Word 设计报告 (.docx)", detail.report_url, true);
    addLink("下载 OpenVSP 模型 (.vsp3)", detail.model_url, false);
    addLink("下载三维网格 (.stl)", detail.stl_url, false);

    const list = $("filesList");
    list.innerHTML = "";
    for (const f of detail.files || []) {
      const div = document.createElement("div");
      div.className = "file-item";
      const url = `/api/runs/${detail.run_id}/files/${encodeURIComponent(f.rel_path)}?download=1`;
      div.innerHTML = `<a class="file-name" href="${url}" download title="${escHtml(f.rel_path)}">${escHtml(f.name)}</a><span class="file-size">${fmtSize(f.size_bytes)}</span>`;
      list.appendChild(div);
    }
  }

  function escHtml(s) {
    return String(s ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  }

  // -------------------------------------------------------------------------
  // API Actions
  // -------------------------------------------------------------------------
  async function loadStatus() {
    const res = await fetch("/api/status");
    const data = await res.json();
    state.providers = data.providers || [];
    state.presets = data.presets || [];
    state.runs = data.runs || [];

    const dot = $("engineDot");
    if (data.vspaero_available) {
      dot.classList.add("ready");
      $("engineText").textContent = `${data.openvsp_version} · VSPAERO 就绪`;
    } else {
      $("engineText").textContent = "OpenVSP 未检测到";
    }

    // Providers
    const pSel = $("providerSelect");
    pSel.innerHTML = "";
    for (const p of state.providers) {
      const opt = document.createElement("option");
      opt.value = p.id;
      opt.textContent = p.label;
      pSel.appendChild(opt);
    }
    applyProviderPreset(state.providers[0]?.id || "deepseek");

    // Prompt Presets
    const chips = $("presetChips");
    chips.innerHTML = "";
    for (const pr of state.presets) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "chip";
      btn.textContent = pr.label;
      btn.addEventListener("click", () => {
        $("promptInput").value = pr.prompt;
      });
      chips.appendChild(btn);
    }
    if (!$("promptInput").value && state.presets.length) {
      $("promptInput").value = state.presets[0].prompt;
    }

    refreshRunDropdown();
    if (state.runs.length) {
      await selectRun(state.runs[0].run_id);
    }
  }

  function applyProviderPreset(id) {
    const p = state.providers.find((x) => x.id === id) || state.providers[0];
    if (!p) return;
    $("baseUrlInput").value = p.base_url || "";
    $("modelInput").value = p.default_model || "";
    updateModelDatalist(p.builtin_models || []);
  }

  function updateModelDatalist(models) {
    const dl = $("modelDatalist");
    dl.innerHTML = "";
    for (const m of models) {
      const opt = document.createElement("option");
      opt.value = m;
      dl.appendChild(opt);
    }
  }

  function refreshRunDropdown(selectedId) {
    const sel = $("runSelect");
    sel.innerHTML = "";
    for (const r of state.runs) {
      const opt = document.createElement("option");
      opt.value = r.run_id;
      const ld = r.ld_max != null ? `L/D=${Number(r.ld_max).toFixed(1)}` : "";
      opt.textContent = `${r.title} ${ld ? "(" + ld + ")" : ""}`;
      sel.appendChild(opt);
    }
    if (selectedId) sel.value = selectedId;
  }

  async function selectRun(runId) {
    if (!runId) return;
    const res = await fetch(`/api/runs/${encodeURIComponent(runId)}`);
    if (!res.ok) return;
    const detail = await res.json();
    $("runSelect").value = runId;
    renderRunDetail(detail);
  }

  async function fetchModels() {
    $("btnFetchModels").disabled = true;
    $("modelHint").textContent = "正在请求模型列表...";
    try {
      const res = await fetch("/api/models", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: $("providerSelect").value,
          base_url: $("baseUrlInput").value,
          api_key: $("apiKeyInput").value,
        }),
      });
      const data = await res.json();
      if (data.models && data.models.length) {
        updateModelDatalist(data.models);
        if (!$("modelInput").value) $("modelInput").value = data.models[0];
      }
      $("modelHint").textContent = data.message || "模型列表已更新。";
    } catch (err) {
      $("modelHint").textContent = "获取模型列表失败：" + err.message;
    } finally {
      $("btnFetchModels").disabled = false;
    }
  }

  function fileToBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const res = String(reader.result || "");
        const idx = res.indexOf(",");
        resolve(idx >= 0 ? res.slice(idx + 1) : res);
      };
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }

  async function uploadFiles(fileList, kind) {
    for (const file of fileList) {
      const b64 = await fileToBase64(file);
      const res = await fetch("/api/upload", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: file.name, kind, content_base64: b64 }),
      });
      const data = await res.json();
      if (!data.ok) {
        setStatus("上传失败: " + data.error, "error");
        continue;
      }
      if (kind === "case") {
        state.uploadedCase = data;
      } else {
        state.uploadedDocs.push(data);
      }
    }
    renderUploadSummaries();
  }

  function renderUploadSummaries() {
    const docEl = $("docSummary");
    if (state.uploadedDocs.length) {
      docEl.textContent = `已上传 ${state.uploadedDocs.length} 个文档: ` + state.uploadedDocs.map((d) => d.name).join("、");
      docEl.classList.add("has-files");
      $("btnClearDocs").hidden = false;
    } else {
      docEl.textContent = "未上传文档（Word/PDF/Excel/TXT）";
      docEl.classList.remove("has-files");
      $("btnClearDocs").hidden = true;
    }
    const caseEl = $("caseSummary");
    if (state.uploadedCase) {
      caseEl.textContent = state.uploadedCase.name;
      caseEl.classList.add("has-files");
      $("btnClearCase").hidden = false;
    } else {
      caseEl.textContent = "未指定基线案例";
      caseEl.classList.remove("has-files");
      $("btnClearCase").hidden = true;
    }
  }

  function setBusy(busy) {
    $("btnStartDesign").disabled = busy;
    $("btnModifyDesign").disabled = busy;
    $("btnRunGa").disabled = busy;
    $("btnStopRun").disabled = !busy;
    const dot = $("engineDot");
    dot.classList.toggle("busy", busy);
    dot.classList.toggle("ready", !busy);
  }

  async function startJob(task) {
    if (state.eventSource) {
      state.eventSource.close();
      state.eventSource = null;
    }
    const payload = {
      task,
      offline: $("offlineToggle").checked,
      provider: $("providerSelect").value,
      base_url: $("baseUrlInput").value,
      api_key: $("apiKeyInput").value,
      model: $("modelInput").value,
      prompt: $("promptInput").value,
      attachments: state.uploadedDocs.map((d) => d.path),
      case_model: state.uploadedCase ? state.uploadedCase.path : "",
      parent_model: state.activeDetail ? (state.activeDetail.model_path || "") : "",
      parent_result: state.activeDetail ? (state.activeDetail.result_path || "") : "",
    };
    if (task === "modify" && !payload.parent_model) {
      setStatus("请先选择或生成一个已有 .vsp3 方案，再执行“修改当前设计”。", "error");
      return;
    }

    $("logConsole").innerHTML = "";
    setBusy(true);
    setStatus(`正在启动 ${task.toUpperCase()} 任务（驱动 OpenVSP 3.51.3 + VSPAERO）...`, "");

    try {
      const res = await fetch("/api/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!data.ok) {
        setBusy(false);
        setStatus(data.error || "任务启动失败", "error");
        return;
      }
      state.activeJobId = data.run_id;
      const es = new EventSource(`/api/runs/${encodeURIComponent(data.run_id)}/stream`);
      state.eventSource = es;

      es.addEventListener("log", (ev) => {
        const msg = JSON.parse(ev.data);
        appendLog(msg.line || "");
      });
      es.addEventListener("done", async (ev) => {
        es.close();
        state.eventSource = null;
        state.activeJobId = null;
        setBusy(false);
        const msg = JSON.parse(ev.data);
        const listRes = await fetch("/api/runs");
        const listData = await listRes.json();
        state.runs = listData.runs || [];
        refreshRunDropdown(msg.run_id);
        if (msg.detail) {
          renderRunDetail(msg.detail);
        }
        const ok = msg.detail && msg.detail.result && msg.detail.result.ok;
        if (ok) {
          setStatus("设计完成！已更新三维模型、气动曲线与中文 Word 报告。", "ok");
        } else {
          const errMsg = (msg.detail && msg.detail.result && msg.detail.result.error) || `退出码 ${msg.returncode}`;
          setStatus("任务未成功完成: " + errMsg, "error");
        }
      });
      es.addEventListener("error", () => {
        if (state.activeJobId) {
          es.close();
          state.eventSource = null;
          state.activeJobId = null;
          setBusy(false);
          setStatus("实时日志流中断，请刷新查看运行结果。", "error");
        }
      });
    } catch (err) {
      setBusy(false);
      setStatus("启动异常: " + err.message, "error");
    }
  }

  async function stopJob() {
    if (!state.activeJobId) return;
    await fetch(`/api/runs/${encodeURIComponent(state.activeJobId)}/stop`, { method: "POST" });
    setStatus("已发送停止信号。", "");
  }

  async function openMcpModal() {
    $("mcpModal").hidden = false;
    const res = await fetch("/api/mcp-prompt");
    const data = await res.json();
    $("mcpPromptPre").textContent = data.prompt || "";
    $("mcpJsonPre").textContent = JSON.stringify(data.config_json || {}, null, 2);
  }

  // -------------------------------------------------------------------------
  // Event Wiring
  // -------------------------------------------------------------------------
  function init() {
    viewer = new STLViewer($("stlCanvas"));

    $("providerSelect").addEventListener("change", (e) => applyProviderPreset(e.target.value));
    $("apiKeyInput").addEventListener("input", (e) => {
      if (e.target.value.trim().length > 6) {
        $("offlineToggle").checked = false;
      }
    });
    $("btnFetchModels").addEventListener("click", fetchModels);
    $("runSelect").addEventListener("change", (e) => selectRun(e.target.value));

    $("btnUploadDoc").addEventListener("click", () => $("docUploadInput").click());
    $("docUploadInput").addEventListener("change", (e) => {
      if (e.target.files?.length) uploadFiles(e.target.files, "attachment");
      e.target.value = "";
    });
    $("btnClearDocs").addEventListener("click", () => {
      state.uploadedDocs = [];
      renderUploadSummaries();
    });

    $("btnUploadCase").addEventListener("click", () => $("caseUploadInput").click());
    $("caseUploadInput").addEventListener("change", (e) => {
      if (e.target.files?.length) uploadFiles([e.target.files[0]], "case");
      e.target.value = "";
    });
    $("btnClearCase").addEventListener("click", () => {
      state.uploadedCase = null;
      renderUploadSummaries();
    });

    $("btnStartDesign").addEventListener("click", () => startJob("design"));
    $("btnModifyDesign").addEventListener("click", () => startJob("modify"));
    $("btnRunGa").addEventListener("click", () => startJob("ga"));
    $("btnStopRun").addEventListener("click", stopJob);
    $("btnClearLogs").addEventListener("click", () => { $("logConsole").innerHTML = ""; });

    // Viewport controls
    document.querySelectorAll(".vp-btn[data-view]").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll(".vp-btn[data-view]").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        viewer.setView(btn.dataset.view);
      });
    });
    $("btnToggleWire").addEventListener("click", () => {
      viewer.wireframe = !viewer.wireframe;
      $("btnToggleWire").classList.toggle("active", viewer.wireframe);
      viewer.render();
    });

    // Tabs
    document.querySelectorAll(".tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
        document.querySelectorAll(".tab-pane").forEach((p) => p.classList.remove("active"));
        btn.classList.add("active");
        $("tab-" + btn.dataset.tab).classList.add("active");
      });
    });

    // MCP modal
    $("btnMcpModal").addEventListener("click", openMcpModal);
    $("btnCloseMcp").addEventListener("click", () => { $("mcpModal").hidden = true; });
    $("mcpModal").addEventListener("click", (e) => {
      if (e.target === $("mcpModal")) $("mcpModal").hidden = true;
    });
    $("btnCopyMcpPrompt").addEventListener("click", () => {
      navigator.clipboard?.writeText($("mcpPromptPre").textContent || "");
      $("btnCopyMcpPrompt").textContent = "已复制";
      setTimeout(() => { $("btnCopyMcpPrompt").textContent = "复制提示词"; }, 1500);
    });
    $("btnCopyMcpJson").addEventListener("click", () => {
      navigator.clipboard?.writeText($("mcpJsonPre").textContent || "");
      $("btnCopyMcpJson").textContent = "已复制";
      setTimeout(() => { $("btnCopyMcpJson").textContent = "复制 JSON"; }, 1500);
    });

    loadStatus();
  }

  document.addEventListener("DOMContentLoaded", init);
})();
