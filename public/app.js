import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { mountChat, renderCodeBlockInto, renderMarkdownInto, renderSvgInto } from "/vendor/chat-renderer.js";

const STATUS_STYLE = {
  todo: { label: "Todo", color: 0x38bdf8, radius: 5.2, speed: 0.26, yOffset: 0.4 },
  in_progress: { label: "Running", color: 0xf59e0b, radius: 8.2, speed: 0.32, yOffset: -0.2 },
  completed: { label: "Completed", color: 0x10b981, radius: 11.2, speed: 0.11, yOffset: 0.6 },
};

const PRIORITY_SCALE = {
  low: 0.48,
  medium: 0.64,
  high: 0.85,
};

const state = {
  tasks: [],
  tools: [],
  mcpUrl: "http://127.0.0.1:3000/mcp",
  filter: "all",
  search: "",
  selectedId: null,
  resultTaskId: null,
  resultTab: "preview",
  activeFileIndex: 0,
  fileSvgPreview: false,
  serverClockOffsetMs: 0,
  etaFloorSec: new Map(),
  fastModel: "qwen/qwen3.8-27b",
  proModel: "openai/gpt-oss-120b",
  chatHidden: false,
  chatWidth: 360,
  tasksLoaded: false,
  threadId: null,
  sessions: [],
  historyOpen: false,
  chatMessages: [
    {
      id: "welcome-msg",
      role: "assistant",
      model: "Nexora AI",
      text:
        "Hi! Main **Nexora AI** hoon. Koi bhi project task create karein (jaise **Tic Tac Toe**, **Calculator**, **AI Image**, ya **Flowchart**), phir bas **Start** dabaiye — task `0% → 100%` ETA ke saath complete hoga aur completed task par click karte hi **live result dialog** khulega!",
    },
  ],
  autoOrbit: true,
  mobileTab: "scene",
};

const el = {
  canvas: document.getElementById("scene-canvas"),
  tooltip: document.getElementById("hover-tooltip"),
  mcpPill: document.getElementById("mcp-pill"),
  mcpPillText: document.getElementById("mcp-pill-text"),
  groqPill: document.getElementById("groq-pill"),
  groqPillText: document.getElementById("groq-pill-text"),
  cachePill: document.getElementById("cache-pill"),
  cachePillText: document.getElementById("cache-pill-text"),
  cacheModal: document.getElementById("cache-modal"),
  cacheBackendLabel: document.getElementById("cache-backend-label"),
  cacheMetricsGrid: document.getElementById("cache-metrics-grid"),
  countTotal: document.getElementById("count-total"),
  countTodo: document.getElementById("count-todo"),
  countProgress: document.getElementById("count-progress"),
  countDone: document.getElementById("count-done"),
  taskList: document.getElementById("task-list"),
  searchInput: document.getElementById("search-input"),
  filterPills: [...document.querySelectorAll(".filter-pill")],
  panelTasks: document.getElementById("panel-tasks"),
  panelChat: document.getElementById("panel-chat"),
  chatMessages: document.getElementById("chat-messages"),
  chatSessionLabel: document.getElementById("chat-session-label"),
  chatHistoryDrawer: document.getElementById("chat-history-drawer"),
  chatSessionsList: document.getElementById("chat-sessions-list"),
  chatForm: document.getElementById("chat-form"),
  chatInput: document.getElementById("chat-input"),
  chatSendBtn: document.getElementById("chat-send-btn"),
  selectedCard: document.getElementById("selected-card"),
  selStatus: document.getElementById("sel-status"),
  selPriority: document.getElementById("sel-priority"),
  selPctBadge: document.getElementById("sel-pct-badge"),
  selTitle: document.getElementById("sel-title"),
  selDesc: document.getElementById("sel-desc"),
  selProgressFill: document.getElementById("sel-progress-fill"),
  selProgressStage: document.getElementById("sel-progress-stage"),
  selPrimaryBtn: document.getElementById("sel-primary-btn"),
  selId: document.getElementById("sel-id"),
  taskModal: document.getElementById("task-modal"),
  modalTitle: document.getElementById("modal-title"),
  taskForm: document.getElementById("task-form"),
  formTaskId: document.getElementById("form-task-id"),
  formTitle: document.getElementById("form-title"),
  formDescription: document.getElementById("form-description"),
  formStatus: document.getElementById("form-status"),
  formPriority: document.getElementById("form-priority"),
  resultModal: document.getElementById("result-modal"),
  resultModalTitle: document.getElementById("result-modal-title"),
  resultModalSummary: document.getElementById("result-modal-summary"),
  resStatusBadge: document.getElementById("res-status-badge"),
  resTypeBadge: document.getElementById("res-type-badge"),
  resultRunningView: document.getElementById("result-running-view"),
  resultReadyView: document.getElementById("result-ready-view"),
  resRunPct: document.getElementById("res-run-pct"),
  resRunEta: document.getElementById("res-run-eta"),
  resRunStage: document.getElementById("res-run-stage"),
  resRunFill: document.getElementById("res-run-fill"),
  resultPreviewPane: document.getElementById("result-preview-pane"),
  resultPreviewLoader: document.getElementById("result-preview-loader"),
  resultSourcePane: document.getElementById("result-source-pane"),
  resultIframe: document.getElementById("result-iframe"),
  resultImageWrap: document.getElementById("result-image-wrap"),
  resultImage: document.getElementById("result-image"),
  resultSvgWrap: document.getElementById("result-svg-wrap"),
  resultMarkdown: document.getElementById("result-markdown"),
  btnHideChat: document.getElementById("btn-hide-chat"),
  floatingShowChatBtn: document.getElementById("floating-show-chat-btn"),
  chatResizeHandle: document.getElementById("chat-resize-handle"),
  tabFilesBtn: document.getElementById("tab-files-btn"),
  fileCountLabel: document.getElementById("file-count-label"),
  fileTreeList: document.getElementById("file-tree-list"),
  activeFileName: document.getElementById("active-file-name"),
  activeFileSize: document.getElementById("active-file-size"),
  btnFileSvgToggle: document.getElementById("btn-file-svg-toggle"),
  resultFileSvg: document.getElementById("result-file-svg"),
  resultFileCode: document.getElementById("result-file-code"),
  btnDownloadResult: document.getElementById("btn-download-result"),
  btnOpenTab: document.getElementById("btn-open-tab"),
  toolsModal: document.getElementById("tools-modal"),
  toolsEndpointLabel: document.getElementById("tools-endpoint-label"),
  toolsList: document.getElementById("tools-list"),
  toastContainer: document.getElementById("toast-container"),
  btnAutoOrbit: document.getElementById("btn-auto-orbit"),
};

// ---------------- Three.js 3D Universe ----------------
const scene = new THREE.Scene();
scene.fog = new THREE.FogExp2(0x050814, 0.022);

const camera = new THREE.PerspectiveCamera(
  52,
  window.innerWidth / window.innerHeight,
  0.1,
  200,
);
camera.position.set(0, 11.5, 22);

const renderer = new THREE.WebGLRenderer({
  canvas: el.canvas,
  antialias: true,
  alpha: true,
});
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.15;

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.06;
controls.minDistance = 6;
controls.maxDistance = 42;
controls.maxPolarAngle = Math.PI * 0.85;
controls.autoRotate = true;
controls.autoRotateSpeed = 0.45;

scene.add(new THREE.AmbientLight(0x94a3b8, 0.9));
const coreLight = new THREE.PointLight(0x38bdf8, 6, 45, 1.4);
scene.add(coreLight);

const rimLight = new THREE.DirectionalLight(0x818cf8, 1.8);
rimLight.position.set(12, 18, 10);
scene.add(rimLight);

const orbitUniverse = new THREE.Group();
scene.add(orbitUniverse);

const grid = new THREE.GridHelper(46, 36, 0x1e3a8a, 0x0f172a);
grid.position.y = -4.2;
grid.material.opacity = 0.35;
grid.material.transparent = true;
orbitUniverse.add(grid);

const starCount = 1200;
const starPositions = new Float32Array(starCount * 3);
for (let i = 0; i < starCount; i++) {
  const r = 18 + Math.random() * 55;
  const theta = Math.random() * Math.PI * 2;
  const phi = Math.acos(2 * Math.random() - 1);
  starPositions[i * 3] = r * Math.sin(phi) * Math.cos(theta);
  starPositions[i * 3 + 1] = r * Math.sin(phi) * Math.sin(theta);
  starPositions[i * 3 + 2] = r * Math.cos(phi);
}
const starGeo = new THREE.BufferGeometry();
starGeo.setAttribute("position", new THREE.BufferAttribute(starPositions, 3));
const stars = new THREE.Points(
  starGeo,
  new THREE.PointsMaterial({ color: 0xbae6fd, size: 0.14, transparent: true, opacity: 0.75 }),
);
scene.add(stars);

const coreGroup = new THREE.Group();
const innerCore = new THREE.Mesh(
  new THREE.SphereGeometry(1.15, 32, 32),
  new THREE.MeshStandardMaterial({
    color: 0x38bdf8,
    emissive: 0x0284c7,
    emissiveIntensity: 1.5,
    roughness: 0.2,
    metalness: 0.3,
  }),
);
const outerWire = new THREE.Mesh(
  new THREE.IcosahedronGeometry(1.85, 1),
  new THREE.MeshBasicMaterial({
    color: 0x818cf8,
    wireframe: true,
    transparent: true,
    opacity: 0.55,
  }),
);
const gyro1 = new THREE.Mesh(
  new THREE.TorusGeometry(2.55, 0.035, 16, 80),
  new THREE.MeshBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.48 }),
);
gyro1.rotation.x = Math.PI * 0.35;
const gyro2 = new THREE.Mesh(
  new THREE.TorusGeometry(2.85, 0.03, 16, 80),
  new THREE.MeshBasicMaterial({ color: 0x818cf8, transparent: true, opacity: 0.35 }),
);
gyro2.rotation.y = Math.PI * 0.4;
coreGroup.add(innerCore, outerWire, gyro1, gyro2);
orbitUniverse.add(coreGroup);

Object.values(STATUS_STYLE).forEach((cfg) => {
  const ring = new THREE.Mesh(
    new THREE.RingGeometry(cfg.radius - 0.03, cfg.radius + 0.03, 110),
    new THREE.MeshBasicMaterial({
      color: cfg.color,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.25,
    }),
  );
  ring.rotation.x = Math.PI / 2;
  ring.position.y = cfg.yOffset;
  orbitUniverse.add(ring);
});

const taskNodesGroup = new THREE.Group();
orbitUniverse.add(taskNodesGroup);
let nodeEntries = [];

let targetOrbitScale = 1;
let currentOrbitScale = 1;
let targetViewOffsetX = 0;
let currentViewOffsetX = 0;

function updateOrbitFraming() {
  if (window.innerWidth <= 960) {
    targetOrbitScale = 0.86;
    targetViewOffsetX = 0;
    return;
  }
  const leftRect = el.panelTasks?.getBoundingClientRect();
  const leftW = (leftRect?.width || 340) + 12;
  const rightW = state.chatHidden ? 0 : (state.chatWidth || 360) + 12;
  const availW = Math.max(300, window.innerWidth - leftW - rightW);
  targetOrbitScale = Math.max(0.56, Math.min(1.28, availW / 740));
  targetViewOffsetX = -(leftW - rightW) / 2;
}

function clearTaskNodes() {
  nodeEntries.forEach((entry) => {
    entry.mesh.geometry.dispose();
    entry.mesh.material.dispose();
    entry.halo.geometry.dispose();
    entry.halo.material.dispose();
    entry.line.geometry.dispose();
    entry.line.material.dispose();
    taskNodesGroup.remove(entry.mesh, entry.halo, entry.line);
  });
  nodeEntries = [];
}

function createGeometryForPriority(priority, scale) {
  if (priority === "high") return new THREE.OctahedronGeometry(scale, 0);
  if (priority === "medium") return new THREE.DodecahedronGeometry(scale * 0.9, 0);
  return new THREE.BoxGeometry(scale * 1.25, scale * 1.25, scale * 1.25);
}

function sync3DTaskNodes() {
  clearTaskNodes();

  const grouped = { todo: [], in_progress: [], completed: [] };
  state.tasks.forEach((t) => {
    (grouped[t.status] ?? grouped.todo).push(t);
  });

  Object.entries(grouped).forEach(([status, list]) => {
    const cfg = STATUS_STYLE[status] ?? STATUS_STYLE.todo;
    list.forEach((task, idx) => {
      const scale = PRIORITY_SCALE[task.priority] ?? 0.62;
      const geo = createGeometryForPriority(task.priority, scale);
      const isSelected = task.id === state.selectedId;
      const mat = new THREE.MeshStandardMaterial({
        color: cfg.color,
        emissive: cfg.color,
        emissiveIntensity:
          status === "in_progress" ? 1.25 : isSelected ? 1.45 : task.priority === "high" ? 0.85 : 0.45,
        roughness: 0.22,
        metalness: 0.55,
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.userData = { taskId: task.id };

      const halo = new THREE.Mesh(
        new THREE.TorusGeometry(scale * 1.5, 0.035, 12, 48),
        new THREE.MeshBasicMaterial({
          color: 0xffffff,
          transparent: true,
          opacity: isSelected || status === "in_progress" ? 0.85 : 0,
        }),
      );
      halo.rotation.x = Math.PI / 2;

      const lineGeo = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(0, 0, 0),
        new THREE.Vector3(cfg.radius, cfg.yOffset, 0),
      ]);
      const lineMat = new THREE.LineBasicMaterial({
        color: cfg.color,
        transparent: true,
        opacity: isSelected ? 0.6 : 0.16,
      });
      const line = new THREE.Line(lineGeo, lineMat);

      const baseAngle = (idx / Math.max(list.length, 1)) * Math.PI * 2;
      taskNodesGroup.add(mesh, halo, line);
      nodeEntries.push({ task, mesh, halo, line, baseAngle, cfg, index: idx });
    });
  });
}

const raycaster = new THREE.Raycaster();
const pointer = new THREE.Vector2();
let pointerDownPos = { x: 0, y: 0 };
let hoveredTaskId = null;

function pickTaskAtPointer(clientX, clientY) {
  const rect = renderer.domElement.getBoundingClientRect();
  pointer.x = ((clientX - rect.left) / rect.width) * 2 - 1;
  pointer.y = -((clientY - rect.top) / rect.height) * 2 + 1;
  raycaster.setFromCamera(pointer, camera);
  const hits = raycaster.intersectObjects(
    nodeEntries.map((n) => n.mesh),
    false,
  );
  return hits[0]?.object?.userData?.taskId ?? null;
}

renderer.domElement.addEventListener("pointerdown", (e) => {
  pointerDownPos = { x: e.clientX, y: e.clientY };
});

renderer.domElement.addEventListener("pointermove", (e) => {
  const taskId = pickTaskAtPointer(e.clientX, e.clientY);
  hoveredTaskId = taskId;
  if (taskId) {
    const task = state.tasks.find((t) => t.id === taskId);
    if (task) {
      renderer.domElement.style.cursor = "pointer";
      const pct = Number(task.progress ?? 0);
      el.tooltip.innerHTML = `<strong>${escapeHtml(task.title)}</strong><br/><span style="color:#94a3b8">${STATUS_STYLE[task.status]?.label ?? task.status} &bull; ${pct}%</span>`;
      el.tooltip.style.left = `${Math.min(e.clientX + 14, window.innerWidth - 250)}px`;
      el.tooltip.style.top = `${Math.max(e.clientY - 12, 12)}px`;
      el.tooltip.classList.remove("hidden");
      return;
    }
  }
  renderer.domElement.style.cursor = "grab";
  el.tooltip.classList.add("hidden");
});

renderer.domElement.addEventListener("pointerup", (e) => {
  const moved = Math.hypot(e.clientX - pointerDownPos.x, e.clientY - pointerDownPos.y);
  if (moved > 6) return;
  const taskId = pickTaskAtPointer(e.clientX, e.clientY);
  if (taskId) {
    selectTask(taskId);
  }
});

const timer = new THREE.Timer();
timer.connect(document);
function animate(timestamp) {
  requestAnimationFrame(animate);
  timer.update(timestamp);
  const t = timer.getElapsed();

  outerWire.rotation.y = t * 0.28;
  outerWire.rotation.x = t * 0.14;
  gyro1.rotation.z = t * 0.35;
  gyro2.rotation.x = t * 0.25;
  innerCore.scale.setScalar(1 + Math.sin(t * 2.2) * 0.05);
  stars.rotation.y = t * 0.012;

  nodeEntries.forEach((entry) => {
    const angle = entry.baseAngle + t * entry.cfg.speed;
    const x = Math.cos(angle) * entry.cfg.radius;
    const z = Math.sin(angle) * entry.cfg.radius;
    const y = entry.cfg.yOffset + Math.sin(t * 1.6 + entry.index) * 0.32;

    entry.mesh.position.set(x, y, z);
    entry.mesh.rotation.x = t * 0.65 + entry.index;
    entry.mesh.rotation.y = t * 0.85;

    if (entry.task.status === "in_progress") {
      entry.mesh.scale.setScalar(1 + Math.sin(t * 6) * 0.12);
    }

    entry.halo.position.set(x, y, z);
    entry.halo.rotation.z = t * 1.4;

    const isHighlighted =
      entry.task.id === state.selectedId ||
      entry.task.id === hoveredTaskId ||
      entry.task.status === "in_progress";
    entry.halo.material.opacity = isHighlighted ? 0.88 : 0;

    const posAttr = entry.line.geometry.getAttribute("position");
    posAttr.setXYZ(1, x, y, z);
    posAttr.needsUpdate = true;
  });

  // Smoothly resize & re-center orbit universe when chat panel hides/shows/stretches
  currentOrbitScale += (targetOrbitScale - currentOrbitScale) * 0.12;
  currentViewOffsetX += (targetViewOffsetX - currentViewOffsetX) * 0.12;
  orbitUniverse.scale.setScalar(currentOrbitScale);
  if (Math.abs(currentViewOffsetX) > 0.5 || Math.abs(targetViewOffsetX) > 0.5) {
    camera.setViewOffset(
      window.innerWidth,
      window.innerHeight,
      currentViewOffsetX,
      0,
      window.innerWidth,
      window.innerHeight,
    );
  } else {
    camera.clearViewOffset();
  }

  controls.update();
  renderer.render(scene, camera);
}
requestAnimationFrame(animate);

window.addEventListener("resize", () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  updateOrbitFraming();
});

// ---------------- Helpers & Formatting ----------------
function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function showToast(message, isError = false) {
  const toast = document.createElement("div");
  toast.className = `toast${isError ? " error" : ""}`;
  toast.textContent = message;
  el.toastContainer.appendChild(toast);
  setTimeout(() => toast.remove(), 3800);
}

async function apiJson(url, options = {}) {
  const res = await fetch(url, {
    headers: { "content-type": "application/json" },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

// ---------------- Data Loading & Real-time SSE ----------------
function upsertTaskInState(updatedTask) {
  const prev = state.tasks.find((t) => t.id === updatedTask.id);
  const idx = state.tasks.findIndex((t) => t.id === updatedTask.id);
  const statusChanged = !prev || prev.status !== updatedTask.status;

  if (updatedTask.status !== "in_progress" || (prev && prev.status !== "in_progress")) {
    state.etaFloorSec.delete(updatedTask.id);
  }

  if (idx >= 0) {
    state.tasks[idx] = updatedTask;
  } else {
    state.tasks.unshift(updatedTask);
  }

  const stageModelMatch = updatedTask.progressStage?.match(/\(([^()]+)\)\.\.\.$|\(([^()]+)\)$/);
  const stageModel = stageModelMatch?.[1] || stageModelMatch?.[2];
  if (stageModel && !stageModel.includes("$0") && !stageModel.includes("Cached") && updatedTask.status === "in_progress") {
    el.groqPillText.textContent = stageModel;
  }

  if (prev && prev.status !== "completed" && updatedTask.status === "completed") {
    showToast(`Completed: "${updatedTask.title}" — click it to view result!`);
  }

  updateCounts();
  renderTaskList();
  renderSelectedCard();
  if (state.resultTaskId === updatedTask.id && !el.resultModal.classList.contains("hidden")) {
    renderResultModal();
  }
  if (statusChanged) {
    sync3DTaskNodes();
  }
}

function connectSse() {
  const es = new EventSource("/api/events");

  es.addEventListener("task-update", (e) => {
    try {
      const payload = JSON.parse(e.data);
      if (payload?.task) {
        upsertTaskInState(payload.task);
      }
    } catch {
      // ignore malformed event
    }
  });

  es.addEventListener("tasks-sync", (e) => {
    try {
      const payload = JSON.parse(e.data);
      if (Array.isArray(payload?.tasks)) {
        const prevSig = state.tasks.map((t) => `${t.id}:${t.status}`).join("|");
        const nextSig = payload.tasks.map((t) => `${t.id}:${t.status}`).join("|");
        state.tasks = payload.tasks;
        updateCounts();
        renderTaskList();
        renderSelectedCard();
        if (state.resultTaskId && !el.resultModal.classList.contains("hidden")) {
          renderResultModal();
        }
        if (prevSig !== nextSig) {
          sync3DTaskNodes();
        }
      }
    } catch {
      // ignore
    }
  });
}

async function loadStatus() {
  try {
    const status = await apiJson("/api/status");
    if (status.serverTime) {
      const parsedServerMs = Date.parse(status.serverTime);
      if (Number.isFinite(parsedServerMs)) {
        state.serverClockOffsetMs = parsedServerMs - Date.now();
      }
    }
    state.tools = status.tools ?? [];
    state.mcpUrl = status.mcpUrl ?? state.mcpUrl;
    el.toolsEndpointLabel.textContent = state.mcpUrl;

    if (status.mcpConnected) {
      el.mcpPill.className = "pill pill-ok";
      el.mcpPillText.textContent = `MCP Online (${state.tools.length} tools)`;
    } else {
      el.mcpPill.className = "pill pill-err";
      el.mcpPillText.textContent = "MCP Offline";
    }

    const hasGemini = Boolean(status.geminiConfigured && !status.geminiCoolingDown);
    const hasOllama = Boolean(status.ollama?.available && status.ollama?.modelInstalled);
    const ollamaName = status.ollama?.model ?? "qwen3.5:2b-q4_K_M";
    state.fastModel = status.model ?? state.fastModel;
    state.proModel = status.proModel ?? state.proModel;
    const activeModel = status.activeModel || state.fastModel;

    if (status.groqCoolingDown) {
      if (hasGemini) {
        el.groqPill.className = "pill pill-ok";
        el.groqPillText.textContent = status.geminiModel || "gemini-2.5-flash";
      } else if (hasOllama) {
        el.groqPill.className = "pill pill-ok";
        el.groqPillText.textContent = ollamaName;
      } else {
        el.groqPill.className = "pill pill-warn";
        el.groqPillText.textContent = `Cooldown (${status.groqCooldownSec}s)`;
      }
    } else if (status.groqConfigured || hasGemini || hasOllama) {
      el.groqPill.className = "pill pill-ok";
      el.groqPillText.textContent = activeModel;
    } else {
      el.groqPill.className = "pill pill-warn";
      el.groqPillText.textContent = "AI Offline";
    }
    el.groqPill.title = `Active Model: ${activeModel} | Fast: ${state.fastModel} | Pro: ${state.proModel} | Fallback: ${status.geminiModel || "gemini-2.5-flash"} -> ${ollamaName}`;
    if (status.cache) {
      renderCacheMetrics(status.cache);
    }
    renderToolsModal();
  } catch {
    el.mcpPill.className = "pill pill-err";
    el.mcpPillText.textContent = "Bridge Offline";
  }
}

async function loadTasks() {
  try {
    const data = await apiJson("/api/tasks");
    state.tasks = Array.isArray(data.tasks) ? data.tasks : [];
    state.tasksLoaded = true;
    renderAll();
    renderChat();
  } catch (err) {
    el.taskList.innerHTML = `<div class="empty-state">Unable to reach MCP server.<br/>${escapeHtml(err.message)}</div>`;
    showToast(err.message, true);
  }
}

// ---------------- Rendering ----------------
function formatEtaCountdown(task) {
  if (task.status !== "in_progress") return "";
  if (!task.etaAt) return "ETA --";
  const syncedNow = Date.now() + state.serverClockOffsetMs;
  const diffMs = new Date(task.etaAt).getTime() - syncedNow;
  const rawSec = Math.max(0, Math.ceil(diffMs / 1000));
  const prevFloor = state.etaFloorSec.get(task.id);
  const sec = prevFloor !== undefined ? Math.min(prevFloor, rawSec) : rawSec;
  state.etaFloorSec.set(task.id, sec);
  if (sec >= 60) {
    const mins = Math.floor(sec / 60);
    const remSec = sec % 60;
    return `ETA ${mins}m ${remSec}s`;
  }
  return `ETA ${sec}s`;
}

function getTaskFiles(task) {
  if (Array.isArray(task.resultFiles) && task.resultFiles.length > 0) {
    return task.resultFiles;
  }
  if (task.resultContent) {
    const path =
      task.resultType === "html"
        ? "index.html"
        : task.resultType === "svg"
          ? "diagram.svg"
          : task.resultType === "image"
            ? "image.svg"
            : "result.md";
    const language =
      task.resultType === "html"
        ? "html"
        : task.resultType === "svg"
          ? "image/svg+xml"
          : "markdown";
    return [{ path, content: task.resultContent, language }];
  }
  return [];
}

function decodeSvgIfNeeded(content) {
  if (!content) return "";
  if (/^\s*(?:<\?xml[\s\S]*?)?<svg[\s>]/i.test(content)) {
    return content;
  }
  const b64Match = content.match(/^data:image\/svg\+xml;base64,([\s\S]+)$/i);
  if (b64Match) {
    try {
      const bin = atob(b64Match[1]);
      const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
      return new TextDecoder("utf-8").decode(bytes);
    } catch {
      return "";
    }
  }
  return "";
}

function formatBytes(str) {
  const bytes = new Blob([str ?? ""]).size;
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function updateCounts() {
  el.countTotal.textContent = state.tasks.length;
  el.countTodo.textContent = state.tasks.filter((t) => t.status === "todo").length;
  el.countProgress.textContent = state.tasks.filter((t) => t.status === "in_progress").length;
  el.countDone.textContent = state.tasks.filter((t) => t.status === "completed").length;
}

function renderTaskList() {
  const q = state.search.trim().toLowerCase();
  const filtered = state.tasks.filter((t) => {
    const matchesFilter = state.filter === "all" || t.status === state.filter;
    const matchesSearch =
      !q ||
      t.title.toLowerCase().includes(q) ||
      t.description.toLowerCase().includes(q);
    return matchesFilter && matchesSearch;
  });

  if (filtered.length === 0) {
    el.taskList.innerHTML = `<div class="empty-state">No tasks match this filter. Click <strong>+ New Task</strong> or ask Nexora AI!</div>`;
    return;
  }

  el.taskList.innerHTML = filtered
    .map((task) => {
      const pct = Number(task.progress ?? (task.status === "completed" ? 100 : 0));
      const stage = task.progressStage ?? (task.status === "completed" ? "Completed" : "Ready");
      const selectedClass = task.id === state.selectedId ? " selected" : "";
      const stateClass =
        task.status === "completed"
          ? " completed-card"
          : task.status === "in_progress"
            ? " running-card"
            : "";

      const primaryBtn =
        task.status === "todo"
          ? `<button class="mini-btn start" data-action="start" data-id="${escapeHtml(task.id)}" type="button">&#9654; Start</button>`
          : task.status === "completed"
            ? `<button class="mini-btn open-res" data-action="open-result" data-id="${escapeHtml(task.id)}" type="button">Open Result</button>`
            : `<span class="mini-btn" style="cursor:default">Running ${pct}%</span>`;

      const errHtml = task.errorMessage
        ? `<div class="task-error">${escapeHtml(task.errorMessage)}</div>`
        : "";

      const etaLabel = formatEtaCountdown(task);
      const etaHtml = etaLabel
        ? `<span class="eta-inline" data-eta-id="${escapeHtml(task.id)}">${etaLabel}</span>`
        : "";

      return `
      <article class="task-card${selectedClass}${stateClass}" data-id="${escapeHtml(task.id)}">
        <div class="task-card-top">
          <h3 class="task-title">${escapeHtml(task.title)}</h3>
          <div class="card-actions">
            <button class="mini-btn edit" data-action="edit" data-id="${escapeHtml(task.id)}" type="button" title="Edit">Edit</button>
            <button class="mini-btn del" data-action="delete" data-id="${escapeHtml(task.id)}" type="button" title="Delete">&times;</button>
          </div>
        </div>
        <p class="task-desc">${escapeHtml(task.description)}</p>
        <div class="progress-wrap">
          <div class="progress-head">
            <span class="progress-stage">${escapeHtml(stage)}</span>
            <span class="progress-numbers">${etaHtml}<span class="progress-pct">${pct}%</span></span>
          </div>
          <div class="progress-track">
            <div class="progress-fill ${escapeHtml(task.status)}" style="width: ${pct}%"></div>
          </div>
        </div>
        ${errHtml}
        <div class="task-foot">
          <div class="tag-row">
            <span class="tag tag-${escapeHtml(task.status)}">${STATUS_STYLE[task.status]?.label ?? task.status}</span>
            <span class="tag tag-${escapeHtml(task.priority)}">${escapeHtml(task.priority)}</span>
          </div>
          ${primaryBtn}
        </div>
      </article>`;
    })
    .join("");
}

function renderSelectedCard() {
  const task = state.tasks.find((t) => t.id === state.selectedId);
  if (!task) {
    el.selectedCard.classList.add("hidden");
    return;
  }
  const pct = Number(task.progress ?? (task.status === "completed" ? 100 : 0));
  el.selStatus.className = `tag tag-${task.status}`;
  el.selStatus.textContent = STATUS_STYLE[task.status]?.label ?? task.status;
  el.selPriority.className = `tag tag-${task.priority}`;
  el.selPriority.textContent = `${task.priority} priority`;
  el.selPctBadge.textContent = `${pct}%`;
  el.selTitle.textContent = task.title;
  el.selDesc.textContent = task.description;
  el.selProgressFill.style.width = `${pct}%`;
  el.selProgressFill.className = `progress-fill ${task.status}`;
  const etaLabel = formatEtaCountdown(task);
  el.selProgressStage.textContent = etaLabel
    ? `${task.progressStage ?? "Running"} • ${etaLabel}`
    : (task.progressStage ?? "Ready");
  el.selId.textContent = task.id;

  if (task.status === "todo") {
    el.selPrimaryBtn.textContent = "▶ Start Task";
    el.selPrimaryBtn.className = "btn btn-start btn-sm";
    el.selPrimaryBtn.disabled = false;
  } else if (task.status === "in_progress") {
    el.selPrimaryBtn.textContent = `Running (${pct}%)`;
    el.selPrimaryBtn.className = "btn btn-ghost btn-sm";
    el.selPrimaryBtn.disabled = false;
  } else {
    el.selPrimaryBtn.textContent = "Open Result";
    el.selPrimaryBtn.className = "btn btn-primary btn-sm";
    el.selPrimaryBtn.disabled = false;
  }

  el.selectedCard.classList.remove("hidden");
}

function renderFilesExplorer(task) {
  const files = getTaskFiles(task);
  el.fileCountLabel.textContent = String(files.length);
  el.tabFilesBtn.textContent = `Files & Code (${files.length})`;

  if (files.length === 0) {
    el.fileTreeList.innerHTML = `<div class="empty-state">No files</div>`;
    el.activeFileName.textContent = "-";
    el.activeFileSize.textContent = "0 B";
    renderCodeBlockInto(el.resultFileCode, "// No source files", "plaintext");
    return;
  }

  if (state.activeFileIndex >= files.length) {
    state.activeFileIndex = 0;
  }

  el.fileTreeList.innerHTML = files
    .map(
      (f, idx) => `
      <button type="button" class="file-item${idx === state.activeFileIndex ? " active" : ""}" data-file-idx="${idx}">
        <span>${escapeHtml(f.path)}</span>
        <span class="file-item-size">${formatBytes(f.content)}</span>
      </button>`,
    )
    .join("");

  const activeFile = files[state.activeFileIndex];
  const isSvgFile =
    /\.svg$/i.test(activeFile.path) ||
    activeFile.language === "image/svg+xml" ||
    Boolean(decodeSvgIfNeeded(activeFile.content));

  el.activeFileName.textContent = activeFile.path;
  el.activeFileSize.textContent = formatBytes(activeFile.content);
  el.btnFileSvgToggle.classList.toggle("hidden", !isSvgFile);

  if (isSvgFile && state.fileSvgPreview) {
    const svgText = decodeSvgIfNeeded(activeFile.content) || activeFile.content;
    el.btnFileSvgToggle.textContent = "View Source";
    el.resultFileCode.classList.add("hidden");
    el.resultFileSvg.classList.remove("hidden");
    renderSvgInto(el.resultFileSvg, svgText);
  } else {
    el.btnFileSvgToggle.textContent = "Preview SVG";
    el.resultFileSvg.classList.add("hidden");
    el.resultFileCode.classList.remove("hidden");
    const displayContent = isSvgFile ? (decodeSvgIfNeeded(activeFile.content) || activeFile.content) : activeFile.content;
    renderCodeBlockInto(
      el.resultFileCode,
      displayContent,
      isSvgFile ? "svg" : (activeFile.language || "plaintext"),
    );
  }
}

let previewLoaderTimer = null;
function showPreviewLoader(message = "Loading live interactive result...") {
  if (!el.resultPreviewLoader) return;
  const span = el.resultPreviewLoader.querySelector("span");
  if (span) span.textContent = message;
  el.resultPreviewLoader.classList.remove("hidden");
  clearTimeout(previewLoaderTimer);
  previewLoaderTimer = setTimeout(() => hidePreviewLoader(), 6000);
}
function hidePreviewLoader() {
  clearTimeout(previewLoaderTimer);
  el.resultPreviewLoader?.classList.add("hidden");
}

function renderResultModal() {
  const task = state.tasks.find((t) => t.id === state.resultTaskId);
  if (!task) {
    el.resultModal.classList.add("hidden");
    return;
  }

  const pct = Number(task.progress ?? 0);
  const files = getTaskFiles(task);
  el.resultModalTitle.textContent = task.title;
  el.resultModalSummary.textContent = task.resultSummary || task.description;

  if (task.status === "in_progress" || !task.resultContent) {
    el.resStatusBadge.className = "tag tag-in_progress";
    el.resStatusBadge.textContent = `Running • ${pct}%`;
    el.resTypeBadge.textContent = "Executing";
    el.btnOpenTab.classList.add("hidden");
    el.btnDownloadResult.textContent = "Download";
    el.resultRunningView.classList.remove("hidden");
    el.resultReadyView.classList.add("hidden");
    el.resRunPct.textContent = `${pct}%`;
    el.resRunEta.textContent = formatEtaCountdown(task) || "ETA --";
    el.resRunStage.textContent = task.progressStage || "Generating result...";
    el.resRunFill.style.width = `${pct}%`;
    return;
  }

  el.resStatusBadge.className = "tag tag-completed";
  el.resStatusBadge.textContent = "Completed • 100%";
  const isImageTaskResult = task.resultType === "image";
  const isSvgOutput =
    !isImageTaskResult &&
    (task.resultType === "svg" || /^\s*(?:<\?xml[^>]*>\s*)?<svg[\s>]/i.test(task.resultContent));
  const inlineSvgFromImage =
    isImageTaskResult ? decodeSvgIfNeeded(task.resultContent) : "";

  el.resTypeBadge.textContent = isSvgOutput
    ? "SVG Vector Graphic"
    : isImageTaskResult
      ? "AI Generated Image"
      : files.length > 1
        ? `${files.length} Build Files`
        : task.resultType === "html"
          ? "Interactive Live App"
          : "Rich Output";
  el.btnDownloadResult.textContent =
    files.length > 1 ? `Download ZIP (${files.length})` : "Download File";
  el.btnOpenTab.classList.toggle(
    "hidden",
    task.resultType !== "html" && !isImageTaskResult && !isSvgOutput,
  );
  // Hide Files & Code completely when task output is an Image
  el.tabFilesBtn.classList.toggle("hidden", isImageTaskResult);
  if (isImageTaskResult && state.resultTab !== "preview") {
    state.resultTab = "preview";
    el.resultPreviewPane.classList.remove("hidden");
    el.resultSourcePane.classList.add("hidden");
    document.querySelectorAll(".result-tab").forEach((b) => {
      b.classList.toggle("active", b.dataset.resTab === "preview");
    });
  }

  el.resultRunningView.classList.add("hidden");
  el.resultReadyView.classList.remove("hidden");

  if (task.resultType === "html") {
    el.resultIframe.classList.remove("hidden");
    el.resultImageWrap.classList.add("hidden");
    el.resultSvgWrap.classList.add("hidden");
    el.resultMarkdown.classList.add("hidden");
    const nextKey = `${task.id}:${task.updatedAt}:${task.resultContent.length}`;
    if (el.resultIframe.dataset.loadedKey !== nextKey) {
      showPreviewLoader("Rendering live interactive app...");
      el.resultIframe.srcdoc = task.resultContent;
      el.resultIframe.dataset.loadedKey = nextKey;
    } else {
      hidePreviewLoader();
    }
  } else if (isImageTaskResult) {
    el.resultIframe.classList.add("hidden");
    el.resultSvgWrap.classList.add("hidden");
    el.resultMarkdown.classList.add("hidden");
    el.resultImageWrap.classList.remove("hidden");
    if (el.resultImage.dataset.loadedSrc !== task.resultContent) {
      showPreviewLoader("Loading generated image...");
      el.resultImage.dataset.loadedSrc = task.resultContent;
      el.resultImage.src = task.resultContent;
      if (el.resultImage.complete) hidePreviewLoader();
    } else {
      hidePreviewLoader();
    }
  } else if (isSvgOutput) {
    el.resultIframe.classList.add("hidden");
    el.resultImageWrap.classList.add("hidden");
    el.resultMarkdown.classList.add("hidden");
    el.resultSvgWrap.classList.remove("hidden");
    hidePreviewLoader();
    renderSvgInto(el.resultSvgWrap, task.resultContent);
  } else {
    el.resultIframe.classList.add("hidden");
    el.resultImageWrap.classList.add("hidden");
    el.resultSvgWrap.classList.add("hidden");
    el.resultMarkdown.classList.remove("hidden");
    hidePreviewLoader();
    renderMarkdownInto(el.resultMarkdown, task.resultContent);
  }

  if (!isImageTaskResult) {
    renderFilesExplorer(task);
  }
}

function openResultDialog(taskId) {
  const task = state.tasks.find((t) => t.id === taskId);
  if (!task) return;

  state.resultTaskId = taskId;
  state.resultTab = "preview";
  state.activeFileIndex = 0;
  document.querySelectorAll(".result-tab").forEach((b) => {
    b.classList.toggle("active", b.dataset.resTab === "preview");
  });
  el.resultPreviewPane.classList.remove("hidden");
  el.resultSourcePane.classList.add("hidden");

  // Auto-generate deliverable if a legacy completed task has no saved result yet
  if (task.status === "completed" && !task.resultContent) {
    void startTaskExecution(task.id, true);
  }

  renderResultModal();
  el.resultModal.classList.remove("hidden");
}

function renderCacheMetrics(c) {
  const isRedis = c.backend === "redis";
  el.cachePill.className = `pill pill-btn ${isRedis ? "pill-ok" : "pill-warn"}`;
  el.cachePillText.textContent = isRedis
    ? `Redis (${c.hitRatePct}% hit)`
    : `L1 Cache (${c.hitRatePct}% hit)`;

  el.cacheBackendLabel.textContent = isRedis
    ? `Connected to Redis at ${c.redisTarget}`
    : `Redis offline at ${c.redisTarget} — active L1 in-memory LRU fallback`;

  el.cacheMetricsGrid.innerHTML = `
    <div class="metric-card"><span>Backend</span><strong>${isRedis ? "Redis" : "L1 Fallback"}</strong></div>
    <div class="metric-card"><span>Cache Hit Rate</span><strong>${c.hitRatePct}%</strong></div>
    <div class="metric-card"><span>DB Queries Saved</span><strong>${c.dbQueriesSaved}</strong></div>
    <div class="metric-card"><span>LLM Calls Saved</span><strong>${c.llmCallsSaved}</strong></div>
    <div class="metric-card"><span>Est. Tokens Saved</span><strong>${c.estimatedTokensSaved.toLocaleString()}</strong></div>
    <div class="metric-card"><span>Fast (${escapeHtml(state.fastModel)}) / Pro (120B)</span><strong>${c.fastModelCalls} / ${c.proModelCalls}</strong></div>
    <div class="metric-card"><span>Gemini / Ollama Fallbacks</span><strong>${c.geminiFallbacks ?? 0} / ${c.ollamaFallbacks ?? 0}</strong></div>
  `;
}

function renderToolsModal() {
  if (!state.tools.length) {
    el.toolsList.innerHTML = `<div class="empty-state">No tools loaded yet (ensure MCP server is running on port 3000).</div>`;
    return;
  }
  el.toolsList.innerHTML = state.tools
    .map(
      (tool) => `
      <div class="tool-item">
        <h3>${escapeHtml(tool.name)}</h3>
        <p>${escapeHtml(tool.description ?? "")}</p>
        <pre>${escapeHtml(JSON.stringify(tool.inputSchema ?? {}, null, 2))}</pre>
      </div>`,
    )
    .join("");
}

function renderAll() {
  updateCounts();
  renderTaskList();
  renderSelectedCard();
  sync3DTaskNodes();
  if (state.resultTaskId && !el.resultModal.classList.contains("hidden")) {
    renderResultModal();
  }
}

function selectTask(id) {
  state.selectedId = id;
  renderAll();
}

// ---------------- Actions ----------------
async function startTaskExecution(id, force = false) {
  try {
    const query = force ? "?force=true" : "";
    const res = await apiJson(`/api/tasks/${encodeURIComponent(id)}/start${query}`, {
      method: "POST",
      body: "{}",
    });
    if (res?.task) {
      upsertTaskInState(res.task);
    }
    if (res?.queued) {
      showToast(`Queued "${res.task?.title ?? "Task"}" (${res.task?.priority ?? ""} priority) — runs after active task finishes`);
    } else {
      showToast("Task started! Running autonomously 0% → 100%");
    }
  } catch (err) {
    showToast(err.message, true);
  }
}

async function deleteTaskById(id) {
  try {
    await apiJson(`/api/tasks/${encodeURIComponent(id)}`, { method: "DELETE" });
    if (state.selectedId === id) state.selectedId = null;
    if (state.resultTaskId === id) {
      state.resultTaskId = null;
      el.resultModal.classList.add("hidden");
    }
    showToast("Task deleted");
    await Promise.all([loadTasks(), loadStatus()]);
  } catch (err) {
    showToast(err.message, true);
  }
}

function openTaskModal(task = null) {
  el.formTaskId.value = task?.id ?? "";
  el.modalTitle.textContent = task ? "Edit Task" : "Create New Task";
  el.formTitle.value = task?.title ?? "";
  el.formDescription.value = task?.description ?? "";
  el.formStatus.value = task?.status ?? "todo";
  el.formPriority.value = task?.priority ?? "medium";
  el.taskModal.classList.remove("hidden");
  el.formTitle.focus();
}

function closeTaskModal() {
  el.taskModal.classList.add("hidden");
}

const chatUi = mountChat(el.chatMessages, state.chatMessages, {
  onEditMessage: async (msg, nextText) => {
    if (!msg.dbId || !nextText?.trim()) return false;
    try {
      await apiJson(`/api/chat/messages/${encodeURIComponent(msg.dbId)}`, {
        method: "PATCH",
        body: JSON.stringify({ content: nextText.trim() }),
      });
      const target = state.chatMessages.find((m) => m.dbId === msg.dbId || m.id === msg.id);
      if (target) target.text = nextText.trim();
      renderChat();
      await loadChatSessions();
      showToast("Message updated");
      return true;
    } catch (err) {
      showToast(err.message, true);
      return false;
    }
  },
  onDeleteMessage: async (msg) => {
    try {
      if (msg.dbId) {
        await apiJson(`/api/chat/messages/${encodeURIComponent(msg.dbId)}`, {
          method: "DELETE",
        });
      }
      state.chatMessages = state.chatMessages.filter((m) => m.id !== msg.id && (!msg.dbId || m.dbId !== msg.dbId));
      renderChat();
      if (msg.dbId) await loadChatSessions();
      showToast("Message deleted");
    } catch (err) {
      showToast(err.message, true);
    }
  },
});

function formatChatTime(dateValue) {
  const d = dateValue ? new Date(dateValue) : new Date();
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function renderChat() {
  const validIds = state.tasksLoaded ? state.tasks.map((t) => t.id) : null;
  chatUi.update([...state.chatMessages], validIds);
}

function renderChatSessions() {
  if (!state.sessions.length) {
    el.chatSessionsList.innerHTML = `<div class="empty-state" style="padding:12px">No saved chats yet.</div>`;
    return;
  }
  el.chatSessionsList.innerHTML = state.sessions
    .map(
      (s) => `
      <div class="session-item${s.id === state.threadId ? " active" : ""}" data-session-id="${escapeHtml(s.id)}">
        <div class="session-info">
          <div class="session-title">${escapeHtml(s.title)}</div>
          <div class="session-meta">${s.messageCount ?? 0} msgs</div>
        </div>
        <div class="card-actions">
          <button class="mini-btn" data-sess-action="rename" data-session-id="${escapeHtml(s.id)}" type="button">Rename</button>
          <button class="mini-btn del" data-sess-action="delete" data-session-id="${escapeHtml(s.id)}" type="button">&times;</button>
        </div>
      </div>`,
    )
    .join("");
}

async function loadChatSessions(autoOpenLatest = false) {
  try {
    const data = await apiJson("/api/chat/sessions");
    state.sessions = Array.isArray(data.sessions) ? data.sessions : [];
    renderChatSessions();
    if (autoOpenLatest && !state.threadId && state.sessions.length > 0) {
      await openChatSession(state.sessions[0].id);
    }
  } catch {
    // non-fatal
  }
}

async function openChatSession(sessionId) {
  try {
    const data = await apiJson(`/api/chat/sessions/${encodeURIComponent(sessionId)}`);
    state.threadId = data.session.id;
    el.chatSessionLabel.textContent = data.session.title;
    state.chatMessages = (data.messages ?? []).map((m) => ({
      id: m.id,
      dbId: m.id,
      role: m.role,
      model: m.modelUsed || undefined,
      timestamp: formatChatTime(m.createdAt),
      text: m.content,
    }));
      if (state.chatMessages.length === 0) {
      state.chatMessages = [
        {
          id: `empty-${Date.now()}`,
          role: "assistant",
          model: "Nexora AI",
          text: `Chat **${data.session.title}** is empty. Send a message below!`,
        },
      ];
    }
    renderChat();
    renderChatSessions();
  } catch (err) {
    showToast(err.message, true);
  }
}

function startFreshChatState() {
  state.threadId = null;
  el.chatSessionLabel.textContent = "Create, run & manage tasks with AI";
  state.chatMessages = [
    {
      id: `welcome-${Date.now()}`,
      role: "assistant",
      model: "Nexora AI",
      timestamp: formatChatTime(),
      text: "Fresh conversation started! Ask Nexora AI to **create**, **start**, **generate images**, or **manage** tasks.",
    },
  ];
  renderChat();
  renderChatSessions();
}

async function sendChatPrompt(text) {
  const trimmed = text.trim();
  if (!trimmed) return;

  const tempUserId = `u-${Date.now()}`;
  const userMsg = {
    id: tempUserId,
    role: "user",
    text: trimmed,
    timestamp: formatChatTime(),
  };
  const pendingId = `a-${Date.now()}`;
  const pendingMsg = {
    id: pendingId,
    role: "assistant",
    pending: true,
    text: "Thinking & calling MCP tools...",
  };

  state.chatMessages.push(userMsg, pendingMsg);
  renderChat();
  el.chatInput.value = "";
  el.chatSendBtn.disabled = true;

  try {
    const res = await apiJson("/api/chat", {
      method: "POST",
      body: JSON.stringify({
        message: trimmed,
        threadId: state.threadId ?? undefined,
      }),
    });
    state.threadId = res.threadId;
    if (res.session?.title) {
      el.chatSessionLabel.textContent = res.session.title;
    }

    const uIdx = state.chatMessages.findIndex((m) => m.id === tempUserId);
    if (uIdx >= 0 && res.userMessage?.id) {
      state.chatMessages[uIdx].dbId = res.userMessage.id;
    }

    const idx = state.chatMessages.findIndex((m) => m.id === pendingId);
    if (idx >= 0) {
      state.chatMessages[idx] = {
        id: res.assistantMessage?.id ?? pendingId,
        dbId: res.assistantMessage?.id,
        role: "assistant",
        model: res.model ?? "AI",
        timestamp: formatChatTime(res.assistantMessage?.createdAt),
        text: res.reply,
      };
      renderChat();
    }
    if (Array.isArray(res.tasks)) {
      state.tasks = res.tasks;
      renderAll();
    } else {
      await loadTasks();
    }
    await Promise.all([loadStatus(), loadChatSessions()]);
  } catch (err) {
    const idx = state.chatMessages.findIndex((m) => m.id === pendingId);
    if (idx >= 0) {
      state.chatMessages[idx] = {
        id: pendingId,
        role: "assistant",
        timestamp: formatChatTime(),
        text: `**Error:** ${err.message}`,
      };
      renderChat();
    }
    showToast(err.message, true);
  } finally {
    el.chatSendBtn.disabled = false;
  }
}

function setMobileTab(tab) {
  if (tab === "new") {
    openTaskModal();
    return;
  }
  state.mobileTab = tab;
  document.querySelectorAll(".mobile-tab").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === tab);
  });
  el.panelTasks.classList.toggle("mobile-open", tab === "tasks");
  el.panelChat.classList.toggle("mobile-open", tab === "chat");
}

// ---------------- Event Listeners ----------------
document.getElementById("btn-new-task").addEventListener("click", () => openTaskModal());
document.getElementById("btn-close-modal").addEventListener("click", closeTaskModal);
document.getElementById("btn-cancel-modal").addEventListener("click", closeTaskModal);
document.getElementById("btn-refresh").addEventListener("click", () => {
  void Promise.all([loadStatus(), loadTasks()]);
});
document.getElementById("btn-tools").addEventListener("click", () => {
  renderToolsModal();
  el.toolsModal.classList.remove("hidden");
});
document.getElementById("btn-close-tools").addEventListener("click", () => {
  el.toolsModal.classList.add("hidden");
});
el.cachePill.addEventListener("click", async () => {
  try {
    const res = await apiJson("/api/cache");
    if (res?.cache) renderCacheMetrics(res.cache);
  } catch {
    // show last known metrics
  }
  el.cacheModal.classList.remove("hidden");
});
document.getElementById("btn-close-cache").addEventListener("click", () => {
  el.cacheModal.classList.add("hidden");
});
document.getElementById("btn-close-selected").addEventListener("click", () => {
  state.selectedId = null;
  renderAll();
});

el.selPrimaryBtn.addEventListener("click", () => {
  const task = state.tasks.find((t) => t.id === state.selectedId);
  if (!task) return;
  if (task.status === "todo") {
    void startTaskExecution(task.id);
  } else {
    openResultDialog(task.id);
  }
});

document.getElementById("sel-edit-btn").addEventListener("click", () => {
  const task = state.tasks.find((t) => t.id === state.selectedId);
  if (task) openTaskModal(task);
});
document.getElementById("sel-delete-btn").addEventListener("click", () => {
  if (state.selectedId) void deleteTaskById(state.selectedId);
});

el.btnAutoOrbit.addEventListener("click", () => {
  state.autoOrbit = !state.autoOrbit;
  controls.autoRotate = state.autoOrbit;
  el.btnAutoOrbit.classList.toggle("active", state.autoOrbit);
});

document.getElementById("btn-reset-cam").addEventListener("click", () => {
  camera.position.set(0, 11.5, 22);
  controls.target.set(0, 0, 0);
  controls.update();
});

el.searchInput.addEventListener("input", (e) => {
  state.search = e.target.value;
  renderTaskList();
});

el.filterPills.forEach((pill) => {
  pill.addEventListener("click", () => {
    state.filter = pill.dataset.filter;
    el.filterPills.forEach((p) => p.classList.toggle("active", p === pill));
    renderTaskList();
  });
});

// Taskbar clicks: completed task opens Dynamic Result Dialog automatically!
el.taskList.addEventListener("click", (e) => {
  const actionBtn = e.target.closest("[data-action]");
  if (actionBtn) {
    e.stopPropagation();
    const { action, id } = actionBtn.dataset;
    if (action === "start") void startTaskExecution(id);
    if (action === "open-result") openResultDialog(id);
    if (action === "delete") void deleteTaskById(id);
    if (action === "edit") {
      const task = state.tasks.find((t) => t.id === id);
      if (task) openTaskModal(task);
    }
    return;
  }

  const card = e.target.closest(".task-card");
  if (!card) return;
  const task = state.tasks.find((t) => t.id === card.dataset.id);
  if (!task) return;

  selectTask(task.id);
  if (task.status === "completed") {
    openResultDialog(task.id);
  } else if (task.status === "in_progress") {
    openResultDialog(task.id);
  } else if (window.innerWidth <= 920) {
    setMobileTab("scene");
  }
});

// Result Modal Controls
document.getElementById("btn-close-result").addEventListener("click", () => {
  el.resultModal.classList.add("hidden");
});
el.btnOpenTab.addEventListener("click", () => {
  const task = state.tasks.find((t) => t.id === state.resultTaskId);
  if (!task?.resultContent) return;
  if (task.resultType === "image" || task.resultType === "svg") {
    window.open(`/api/tasks/${encodeURIComponent(task.id)}/raw`, "_blank", "noopener,noreferrer");
    return;
  }
  if (task.resultType !== "html") return;
  const blob = new Blob([task.resultContent], { type: "text/html;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  window.open(url, "_blank", "noopener,noreferrer");
  setTimeout(() => URL.revokeObjectURL(url), 10000);
});
document.getElementById("btn-regen-result").addEventListener("click", () => {
  if (state.resultTaskId) void startTaskExecution(state.resultTaskId, true);
});
el.btnDownloadResult.addEventListener("click", () => {
  const task = state.tasks.find((t) => t.id === state.resultTaskId);
  if (!task) return;
  const a = document.createElement("a");
  a.href = `/api/tasks/${encodeURIComponent(task.id)}/download`;
  a.click();
});
el.fileTreeList.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-file-idx]");
  if (!btn) return;
  state.activeFileIndex = Number(btn.dataset.fileIdx) || 0;
  state.fileSvgPreview = false;
  const task = state.tasks.find((t) => t.id === state.resultTaskId);
  if (task) renderFilesExplorer(task);
});

el.btnFileSvgToggle.addEventListener("click", () => {
  state.fileSvgPreview = !state.fileSvgPreview;
  const task = state.tasks.find((t) => t.id === state.resultTaskId);
  if (task) renderFilesExplorer(task);
});

document.querySelectorAll(".result-tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    const tab = btn.dataset.resTab;
    state.resultTab = tab;
    document.querySelectorAll(".result-tab").forEach((b) => b.classList.toggle("active", b === btn));
    el.resultPreviewPane.classList.toggle("hidden", tab !== "preview");
    el.resultSourcePane.classList.toggle("hidden", tab !== "source");
  });
});

el.taskForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const id = el.formTaskId.value;
  const payload = {
    title: el.formTitle.value.trim(),
    description: el.formDescription.value.trim(),
    status: el.formStatus.value,
    priority: el.formPriority.value,
  };
  try {
    if (id) {
      await apiJson(`/api/tasks/${encodeURIComponent(id)}`, {
        method: "PUT",
        body: JSON.stringify(payload),
      });
      showToast("Task updated");
    } else {
      await apiJson("/api/tasks", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      showToast("Task created! Click Start to run autonomously.");
    }
    closeTaskModal();
    await Promise.all([loadTasks(), loadStatus()]);
  } catch (err) {
    showToast(err.message, true);
  }
});

el.chatForm.addEventListener("submit", (e) => {
  e.preventDefault();
  void sendChatPrompt(el.chatInput.value);
});

document.querySelectorAll(".chip-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    void sendChatPrompt(btn.dataset.prompt);
  });
});

document.getElementById("btn-clear-chat").addEventListener("click", () => {
  startFreshChatState();
});

document.getElementById("btn-chat-history").addEventListener("click", async () => {
  state.historyOpen = !state.historyOpen;
  el.chatHistoryDrawer.classList.toggle("hidden", !state.historyOpen);
  if (state.historyOpen) {
    await loadChatSessions();
  }
});

document.getElementById("btn-new-session").addEventListener("click", async () => {
  try {
    const res = await apiJson("/api/chat/sessions", {
      method: "POST",
      body: JSON.stringify({ title: "New Chat" }),
    });
    if (res?.session?.id) {
      await loadChatSessions();
      await openChatSession(res.session.id);
    }
  } catch (err) {
    showToast(err.message, true);
  }
});

el.chatSessionsList.addEventListener("click", async (e) => {
  const actionBtn = e.target.closest("[data-sess-action]");
  if (actionBtn) {
    e.stopPropagation();
    const action = actionBtn.dataset.sessAction;
    const sessionId = actionBtn.dataset.sessionId;
    if (action === "rename") {
      const current = state.sessions.find((s) => s.id === sessionId);
      const nextTitle = window.prompt("Rename chat session:", current?.title ?? "Chat");
      if (!nextTitle?.trim()) return;
      await apiJson(`/api/chat/sessions/${encodeURIComponent(sessionId)}`, {
        method: "PATCH",
        body: JSON.stringify({ title: nextTitle.trim() }),
      });
      if (state.threadId === sessionId) {
        el.chatSessionLabel.textContent = nextTitle.trim();
      }
      await loadChatSessions();
    } else if (action === "delete") {
      await apiJson(`/api/chat/sessions/${encodeURIComponent(sessionId)}`, {
        method: "DELETE",
      });
      if (state.threadId === sessionId) {
        startFreshChatState();
      }
      await loadChatSessions();
      showToast("Chat session deleted");
    }
    return;
  }

  const item = e.target.closest("[data-session-id]");
  if (item) {
    await openChatSession(item.dataset.sessionId);
    state.historyOpen = false;
    el.chatHistoryDrawer.classList.add("hidden");
  }
});

// Live 1s countdown ticker for active processing tasks
setInterval(() => {
  const running = state.tasks.filter((t) => t.status === "in_progress");
  if (running.length === 0) return;

  running.forEach((task) => {
    const label = formatEtaCountdown(task);
    const badge = el.taskList.querySelector(`[data-eta-id="${task.id}"]`);
    if (badge) badge.textContent = label;
  });

  const sel = state.tasks.find((t) => t.id === state.selectedId);
  if (sel && sel.status === "in_progress") {
    el.selProgressStage.textContent = `${sel.progressStage ?? "Running"} • ${formatEtaCountdown(sel)}`;
  }

  if (state.resultTaskId && !el.resultModal.classList.contains("hidden")) {
    const resTask = state.tasks.find((t) => t.id === state.resultTaskId);
    if (resTask && resTask.status === "in_progress") {
      el.resRunEta.textContent = formatEtaCountdown(resTask) || "ETA --";
    }
  }
}, 1000);

document.querySelectorAll(".mobile-tab").forEach((btn) => {
  btn.addEventListener("click", () => setMobileTab(btn.dataset.tab));
});

[el.taskModal, el.toolsModal, el.resultModal, el.cacheModal].forEach((backdrop) => {
  backdrop.addEventListener("click", (e) => {
    if (e.target === backdrop) backdrop.classList.add("hidden");
  });
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    [el.resultModal, el.taskModal, el.toolsModal, el.cacheModal].forEach((m) => m.classList.add("hidden"));
  }
});

// Result iframe / image loader hooks + focus iframe for working keyboard shortcuts
el.resultIframe.addEventListener("load", () => {
  hidePreviewLoader();
  try {
    el.resultIframe.contentWindow?.focus();
  } catch {
    // sandbox origin isolation fallback
  }
});
el.resultImage.addEventListener("load", () => hidePreviewLoader());
el.resultImage.addEventListener("error", () => hidePreviewLoader());

// Right Chat Panel Hide/Show + Click-and-Hold Resize (Stretch / Compress)
function applyChatPanelLayout() {
  if (!el.panelChat) return;
  el.panelChat.classList.toggle("chat-hidden", state.chatHidden);
  if (el.floatingShowChatBtn) {
    el.floatingShowChatBtn.classList.toggle("hidden", !state.chatHidden);
  }
  if (window.innerWidth > 960 && !state.chatHidden) {
    el.panelChat.style.width = `${state.chatWidth}px`;
  } else if (window.innerWidth <= 960) {
    el.panelChat.style.width = "";
  }
  updateOrbitFraming();
}

try {
  const savedW = Number(localStorage.getItem("nexora_chat_width"));
  if (Number.isFinite(savedW) && savedW >= 280 && savedW <= 680) {
    state.chatWidth = savedW;
  }
  state.chatHidden = localStorage.getItem("nexora_chat_hidden") === "true";
} catch {
  // ignore
}
applyChatPanelLayout();

function toggleChatPanel(forceShow) {
  state.chatHidden = typeof forceShow === "boolean" ? !forceShow : !state.chatHidden;
  try {
    localStorage.setItem("nexora_chat_hidden", String(state.chatHidden));
  } catch {
    // ignore
  }
  applyChatPanelLayout();
}

el.btnHideChat?.addEventListener("click", () => toggleChatPanel(false));
el.floatingShowChatBtn?.addEventListener("click", () => toggleChatPanel(true));

if (el.chatResizeHandle) {
  el.chatResizeHandle.addEventListener("pointerdown", (startEvt) => {
    if (window.innerWidth <= 960) return;
    startEvt.preventDefault();
    const startX = startEvt.clientX;
    const startW = el.panelChat.getBoundingClientRect().width;
    el.panelChat.classList.add("resizing");
    el.chatResizeHandle.setPointerCapture(startEvt.pointerId);

    const onMove = (moveEvt) => {
      const delta = startX - moveEvt.clientX;
      const maxAllowed = Math.min(700, window.innerWidth - 360);
      const nextWidth = Math.round(Math.max(280, Math.min(maxAllowed, startW + delta)));
      state.chatWidth = nextWidth;
      el.panelChat.style.width = `${nextWidth}px`;
      updateOrbitFraming();
    };

    const onUp = () => {
      el.panelChat.classList.remove("resizing");
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      try {
        localStorage.setItem("nexora_chat_width", String(state.chatWidth));
      } catch {
        // ignore
      }
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  });
}

window.addEventListener("resize", () => applyChatPanelLayout());

// Boot (load tasks first so chat image renderer skips deleted/invalid task URLs without 400/404 noise)
connectSse();
void Promise.all([loadStatus(), loadTasks()]).then(() => loadChatSessions(true));
